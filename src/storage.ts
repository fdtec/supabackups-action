/**
 * Backup dos arquivos do Storage (recurso backup_storage do plano; migration 0028 do painel).
 *
 * A lista dos arquivos vem do próprio banco (storage.objects, com o usuário de leitura); cada
 * arquivo é lido pelo S3 do Storage com as chaves do secret SUPABACKUPS_STORAGE_<REF>,
 * criptografado com a chave age da organização e enviado pelo link que o worker-storage
 * entrega. O nome no armazenamento é opaco: id = HMAC-SHA256(sal, bucket, nome, eTag, tamanho),
 * com o sal que só o secret tem. Os nomes reais ficam só no storage.json, que vai dentro do
 * pacote criptografado do backup.
 *
 * Incremental: o painel responde só os ids que ainda não estão guardados. Nada aqui derruba o
 * backup do banco: o que falhar fica no resumo (parcial ou falha) e volta no próximo backup.
 */
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { type ChavesS3, getS3 } from "./s3.ts";

/** Limite de um PUT no armazenamento (R2: 5 GiB por envio simples). */
export const MAXIMO_ARQUIVO = 5 * 1024 ** 3 - 64 * 1024;
/** Depois disto, não começa mais nenhum envio: o resto vai no próximo backup. */
const TEMPO_MAXIMO_MS = 3.5 * 3600 * 1000;
const LOTE_MARCAR = 500;
const LOTE_CONFIRMAR = 100;

export interface SegredoStorage extends ChavesS3 {
  /** Sal do nome opaco (hex, gerado no navegador). */
  sal: string;
}

/** Lê o JSON do secret SUPABACKUPS_STORAGE_<REF>, montado no navegador pelo painel. */
export function lerSegredoStorage(valor: string, ref: string): SegredoStorage {
  let dados: Record<string, unknown>;
  try {
    dados = JSON.parse(valor) as Record<string, unknown>;
  } catch {
    throw new Error("O secret das chaves do Storage não é um JSON válido. Grave as chaves de novo.");
  }
  const campo = (nome: string) => {
    const v = dados[nome];
    if (typeof v !== "string" || !v.trim()) {
      throw new Error(`O secret das chaves do Storage está sem ${nome}. Grave as chaves de novo.`);
    }
    return v.trim();
  };
  const endpoint = campo("endpoint");
  const permitido = new RegExp(`^https://${ref}\\.(storage\\.)?supabase\\.co/storage/v1/s3/?$`);
  if (!permitido.test(endpoint)) {
    throw new Error("O endpoint do Storage não é o deste projeto. Grave as chaves de novo.");
  }
  const regiao = campo("regiao");
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(regiao)) throw new Error("Região do Storage inválida.");
  const sal = campo("sal");
  if (!/^[0-9a-f]{64}$/.test(sal)) throw new Error("Sal do Storage inválido.");
  return { endpoint, regiao, chaveId: campo("chaveId"), segredo: campo("segredo"), sal };
}

export interface ArquivoDoStorage {
  bucket: string;
  nome: string;
  etag: string;
  bytes: number;
  mimetype: string | null;
}

/** Id opaco do arquivo: muda quando o conteúdo (eTag ou tamanho) muda. */
export async function idDoArquivo(sal: string, arquivo: ArquivoDoStorage): Promise<string> {
  const chave = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(sal.match(/../g) ?? [], (h) => parseInt(h, 16)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const dados = new TextEncoder().encode(
    [arquivo.bucket, arquivo.nome, arquivo.etag, String(arquivo.bytes)].join("\u0000"),
  );
  const assinatura = new Uint8Array(await crypto.subtle.sign("HMAC", chave, dados));
  return Array.from(assinatura.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Lista do banco (uma linha JSON por arquivo, json_build_array). */
export const CONSULTA_ARQUIVOS = `select json_build_array(o.bucket_id, o.name,
  coalesce(o.metadata->>'eTag', ''), coalesce((o.metadata->>'size')::bigint, 0),
  o.metadata->>'mimetype')
from storage.objects o
where o.name is not null
order by o.bucket_id, o.name`;

export function lerArquivos(saida: string): ArquivoDoStorage[] {
  const arquivos: ArquivoDoStorage[] = [];
  for (const linha of saida.split("\n")) {
    if (!linha.trim()) continue;
    const [bucket, nome, etag, bytes, mimetype] = JSON.parse(linha) as unknown[];
    if (typeof bucket !== "string" || typeof nome !== "string") continue;
    arquivos.push({
      bucket,
      nome,
      etag: typeof etag === "string" ? etag : "",
      bytes: typeof bytes === "number" && bytes >= 0 ? bytes : 0,
      mimetype: typeof mimetype === "string" ? mimetype : null,
    });
  }
  return arquivos;
}

export type SituacaoDoStorage = "ok" | "parcial" | "falha";

export interface ResumoDoStorage {
  situacao: SituacaoDoStorage;
  buckets: number;
  arquivos: number;
  bytes: number;
  novos: number;
  falhas: number;
  erro: string | null;
}

export function situacaoDaCopia(total: number, falhas: number): SituacaoDoStorage {
  if (falhas === 0) return "ok";
  return falhas < total ? "parcial" : "falha";
}

/** Caminho do arquivo no S3: /<bucket>/<nome>. */
function caminhoNoS3(arquivo: ArquivoDoStorage): string {
  return `/${arquivo.bucket}/${arquivo.nome}`;
}

/** Confere as chaves no teste de conexão: lista os buckets (ListBuckets). */
export async function testarChaves(chaves: ChavesS3): Promise<{ ok: boolean; erro: string | null }> {
  try {
    const resposta = await getS3(chaves, "/");
    await resposta.body?.cancel();
    if (resposta.ok) return { ok: true, erro: null };
    if (resposta.status === 401 || resposta.status === 403) {
      return { ok: false, erro: "O Storage recusou as chaves S3. Crie um par novo e grave de novo." };
    }
    return { ok: false, erro: `O Storage respondeu ${resposta.status} ao listar os buckets.` };
  } catch {
    return { ok: false, erro: "Não foi possível falar com o Storage do projeto." };
  }
}

export interface Ambiente {
  /** Consulta no banco pelo usuário de leitura; devolve a saída do psql (-A -t). */
  consultar: (sql: string) => Promise<string>;
  /** Pedido ao painel (worker-storage). */
  painel: <T>(corpo: object) => Promise<T>;
  /** Criptografa com a chave age da organização (age -r). */
  criptografar: (entrada: string, saida: string) => Promise<void>;
  pasta: string;
  log: (mensagem: string) => void;
  erroLimpo: (erro: unknown) => string;
}

export interface ItemDoManifesto extends ArquivoDoStorage {
  id: string;
  guardado: boolean;
}

async function copiarUm(
  chaves: ChavesS3,
  arquivo: ArquivoDoStorage,
  url: string,
  ambiente: Ambiente,
  id: string,
): Promise<void> {
  const original = join(ambiente.pasta, `${id}.bin`);
  const cifrado = join(ambiente.pasta, `${id}.age`);
  try {
    const resposta = await getS3(chaves, caminhoNoS3(arquivo));
    if (!resposta.ok || !resposta.body) {
      await resposta.body?.cancel();
      throw new Error(`o Storage respondeu ${resposta.status}`);
    }
    // Em pedaços: o arquivo pode ter até 5 GB e não passa inteiro pela memória.
    const escritor = Bun.file(original).writer();
    for await (const pedaco of resposta.body) escritor.write(pedaco);
    await escritor.end();
    await ambiente.criptografar(original, cifrado);
    await rm(original, { force: true });
    const tamanho = (await stat(cifrado)).size;
    const envio = await fetch(url, {
      method: "PUT",
      body: Bun.file(cifrado),
      headers: { "Content-Length": String(tamanho) },
    });
    if (!envio.ok) throw new Error(`o armazenamento recusou o envio (HTTP ${envio.status})`);
  } finally {
    await rm(original, { force: true });
    await rm(cifrado, { force: true });
  }
}

/**
 * Copia os arquivos que ainda não estão guardados e devolve o resumo e a lista para o
 * storage.json. Nunca lança.
 */
export async function copiarStorage(
  segredo: SegredoStorage,
  ambiente: Ambiente,
): Promise<{ resumo: ResumoDoStorage; itens: ItemDoManifesto[] }> {
  const inicio = Date.now();
  let arquivos: ArquivoDoStorage[];
  try {
    arquivos = lerArquivos(await ambiente.consultar(CONSULTA_ARQUIVOS));
  } catch (erro) {
    return {
      resumo: {
        situacao: "falha",
        buckets: 0,
        arquivos: 0,
        bytes: 0,
        novos: 0,
        falhas: 0,
        erro: `Não foi possível listar os arquivos do Storage: ${ambiente.erroLimpo(erro)}`,
      },
      itens: [],
    };
  }
  const itens: ItemDoManifesto[] = [];
  for (const arquivo of arquivos) {
    // guardado só vira true quando o painel diz que já estava guardado ou confirma o envio.
    itens.push({ ...arquivo, id: await idDoArquivo(segredo.sal, arquivo), guardado: false });
  }
  const porId = new Map(itens.map((i) => [i.id, i]));
  const buckets = new Set(arquivos.map((a) => a.bucket)).size;
  const bytes = arquivos.reduce((soma, a) => soma + a.bytes, 0);
  const resumo: ResumoDoStorage = {
    situacao: "ok",
    buckets,
    arquivos: arquivos.length,
    bytes,
    novos: 0,
    falhas: 0,
    erro: null,
  };
  if (itens.length === 0) return { resumo, itens };

  const erros = new Set<string>();
  const falhados = new Set<string>();
  const falhar = (item: ItemDoManifesto, motivo: string) => {
    falhados.add(item.id);
    item.guardado = false;
    erros.add(motivo);
  };
  try {
    const ids = [...porId.keys()];
    const envios: { id: string; url: string }[] = [];
    for (let i = 0; i < ids.length; i += LOTE_MARCAR) {
      const lote = ids.slice(i, i + LOTE_MARCAR);
      const resposta = await ambiente.painel<{ envios: { id: string; url: string }[] }>({
        acao: "marcar",
        objetos: lote,
      });
      const faltam = new Set(resposta.envios.map((e) => e.id));
      for (const id of lote) {
        const item = porId.get(id);
        if (item && !faltam.has(id)) item.guardado = true;
      }
      envios.push(...resposta.envios.filter((e) => porId.has(e.id)));
    }
    ambiente.log(
      `  storage: ${itens.length} arquivo(s) em ${buckets} bucket(s), ${envios.length} para enviar`,
    );

    const enviados: string[] = [];
    const confirmar = async (forcar: boolean) => {
      while (enviados.length >= LOTE_CONFIRMAR || (forcar && enviados.length > 0)) {
        const lote = enviados.splice(0, LOTE_CONFIRMAR);
        const { confirmados } = await ambiente.painel<{ confirmados: string[] }>({
          acao: "confirmar",
          objetos: lote,
        });
        const ok = new Set(confirmados);
        for (const id of lote) {
          const item = porId.get(id);
          if (!item) continue;
          if (ok.has(id)) {
            item.guardado = true;
            resumo.novos++;
          } else {
            falhar(item, "o armazenamento não confirmou o envio");
          }
        }
      }
    };

    let proximo = 0;
    const trabalhador = async () => {
      while (proximo < envios.length) {
        const envio = envios[proximo++];
        const item = envio ? porId.get(envio.id) : undefined;
        if (!envio || !item) continue;
        if (Date.now() - inicio > TEMPO_MAXIMO_MS) {
          falhar(item, "tempo esgotado; o restante vai no próximo backup");
          continue;
        }
        if (item.bytes > MAXIMO_ARQUIVO) {
          falhar(item, "arquivo maior que 5 GB");
          continue;
        }
        try {
          await copiarUm(segredo, item, envio.url, ambiente, envio.id);
          enviados.push(envio.id);
          await confirmar(false);
        } catch (erro) {
          falhar(item, ambiente.erroLimpo(erro));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, envios.length) }, trabalhador));
    await confirmar(true);
  } catch (erro) {
    erros.add(ambiente.erroLimpo(erro));
  }
  // O que não ficou guardado conta como falha (pedido ao painel que caiu, confirmação que não veio).
  for (const item of itens) if (!item.guardado) falhados.add(item.id);
  resumo.falhas = falhados.size;
  if (resumo.falhas > 0 && erros.size === 0) erros.add("arquivos não enviados");
  resumo.situacao = situacaoDaCopia(itens.length, resumo.falhas);
  if (erros.size > 0) {
    resumo.erro = [...erros].slice(0, 3).join("; ").slice(0, 500);
  }
  return { resumo, itens };
}
