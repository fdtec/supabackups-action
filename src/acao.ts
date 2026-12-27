/**
 * Action central do Supabackups: roda no GitHub Actions do cliente, nos minutos dele.
 *
 *   bun src/acao.ts             # faz os jobs da execução (rotina, projeto, backup ou teste)
 *   bun src/acao.ts --encerrar  # passo final: o que ficou aberto vira falha no painel
 *
 * Pergunta ao painel (supabackups-worker-jobs, com o token da organização) o que fazer. Para cada
 * projeto, lê a connection string do secret do repositório indicado pelo painel e:
 *   - backup: antes do dump, as mesmas duas consultas do teste de conexão, avaliadas pelo painel
 *     (se a conexão deixou de ser somente leitura, o backup não é feito); depois, supabase db dump
 *     (roles, schema e dados com COPY), cada tabela com linhas também em
 *     Parquet (gerado do próprio data.sql, criptografado arquivo a arquivo e enviado pelos links
 *     do worker-envios), manifest.json com colunas, tipos, contagens e arquivos, .tar.gz
 *     criptografado com a chave pública age da organização, envio pelo link assinado que o painel
 *     entregou e resultado ao painel, que confere os arquivos e cuida da retenção; quando o
 *     painel pede (testarRestauracao, uma vez por semana), restaura os .sql ainda em texto num
 *     contêiner supabase/postgres descartável e compara as linhas com o manifesto
 *     (src/restauracao.ts), antes de apagá-los; com storage no job, copia antes do pacote os
 *     arquivos do Storage que ainda não estão guardados (src/storage.ts, worker-storage), com
 *     nomes opacos, e põe a lista com os nomes reais (storage.json) dentro do pacote;
 *   - teste_conexao: duas consultas fixas de leitura (papel do usuário e tabelas com escrita),
 *     cujo resultado o painel avalia;
 *   - restauracao: baixa o pacote pelo link assinado, abre com a chave privada do secret
 *     temporário, restaura no projeto de destino com o comando padrão e compara as linhas com
 *     o manifesto (src/restaurar.ts); o painel apaga os secrets temporários no fim;
 *   - migracao: dump da origem na hora (como no backup, com o usuário de leitura), aplicado no
 *     projeto de destino com o mesmo comando padrão e conferido pelas linhas de cada tabela,
 *     sem criptografar nem enviar nada ao armazenamento.
 *
 * A connection string, a senha e o conteúdo do banco nunca saem do runner: o painel recebe só o
 * arquivo criptografado (que ele não abre), contagens e mensagens de erro já sem segredos.
 */
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  ajustarScript,
  type Conexao,
  ConexaoInvalida,
  ContadorCopy,
  FiltroCopyVazio,
  separarIdentificador,
  type TabelaContada,
  lerConexao,
  lerLinhasPsql,
  lerSegredos,
  limparErro,
  segredo,
  SEPARADOR_PSQL,
  versaoDoDump,
} from "./regras.ts";
import {
  agruparCatalogo,
  agruparChaves,
  chaveTabela,
  type ColunaCatalogo,
  type ColunaParquet,
  COLUNAS_CATALOGO,
  COLUNAS_CHAVES,
  CONSULTA_CATALOGO,
  CONSULTA_CHAVES,
  lerCabecalhoCopy,
  linhaCopyParaJson,
  literal,
  planoParquet,
  tipoParquet,
} from "./parquet.ts";
import { testarRestauracao } from "./restauracao.ts";
import {
  aplicarNoDestino,
  conexaoDoDestino,
  type PedidoDeRestauracao,
  restaurarNoDestino,
} from "./restaurar.ts";
import {
  copiarStorage,
  lerSegredoStorage,
  type ResumoDoStorage,
  type SegredoStorage,
  testarChaves,
} from "./storage.ts";

const CA_SUPABASE = new URL("../supabase-ca-2021.crt", import.meta.url).pathname;
const SECRET_TOKEN = "SUPABACKUPS_WORKER_TOKEN";
const CHAVE_AGE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

interface Job {
  execucaoId: string;
  projetoId: string;
  nome: string;
  ref: string;
  tipo: "backup" | "teste_conexao" | "restauracao" | "migracao";
  /**
   * Nome do secret com a connection string (ex.: SUPABACKUPS_DB_<REF>); na restauração, o do
   * secret temporário com a connection string do destino.
   */
  secret: string;
  /** Só no backup: link assinado de envio (PUT) e o caminho do arquivo no armazenamento. */
  envio?: { url: string; caminho: string };
  /** O painel pede o teste automático de restauração neste backup (src/restauracao.ts). */
  testarRestauracao?: boolean;
  /** Chaves S3 do Storage do projeto (secret SUPABACKUPS_STORAGE_<REF>; src/storage.ts). */
  storage?: { secret: string };
  /** Só na restauração pelo GitHub (src/restaurar.ts). */
  restauracao?: PedidoDeRestauracao;
  /** Só na migração entre projetos: secret temporário e ref do destino. */
  migracao?: { secretDestino: string; destinoRef: string };
}

/** Chaves do Storage do job, já mascaradas; o erro vai para o resumo, sem derrubar o backup. */
function storageDoJob(
  segredos: Record<string, string>,
  job: Job,
): { segredo: SegredoStorage } | { erro: string } | null {
  if (!job.storage) return null;
  try {
    const valor = segredo(segredos, job.storage.secret, "Grave as chaves do Storage no painel.");
    mascarar(valor);
    const lido = lerSegredoStorage(valor, job.ref);
    for (const parte of [lido.segredo, lido.chaveId, lido.sal]) mascarar(parte);
    return { segredo: lido };
  } catch (erro) {
    return { erro: erroLimpo(erro) };
  }
}

interface RespostaJobs {
  chavePublicaAge: string | null;
  jobs: Job[];
}

const TEMP = process.env["RUNNER_TEMP"] || tmpdir();
const ARQUIVO_ABERTAS = join(TEMP, "supabackups-abertas.json");
const segredosConhecidos: string[] = [];

/** Esconde o valor nos logs do GitHub Actions e nas mensagens de erro. */
function mascarar(valor: string): void {
  if (!valor || valor.length < 4) return;
  segredosConhecidos.push(valor);
  if (process.env["GITHUB_ACTIONS"]) console.log(`::add-mask::${valor}`);
}

function erroLimpo(erro: unknown): string {
  return limparErro(erro instanceof Error ? erro.message : String(erro), segredosConhecidos);
}

function tokenDoWorker(segredos: Record<string, string>): string {
  const token = segredos[SECRET_TOKEN]?.trim();
  if (!token) {
    throw new Error(
      `O secret ${SECRET_TOKEN} não está no repositório. Grave o token do worker em Configurações do painel.`,
    );
  }
  mascarar(token);
  return token;
}

async function painel<T>(token: string, funcao: string, corpo: object): Promise<T> {
  const base = (process.env["SUPABACKUPS_PAINEL_URL"] ?? "").trim().replace(/\/$/, "");
  if (!base) throw new Error("Input painel-url vazio.");
  const resposta = await fetch(`${base}/functions/v1/supabackups-${funcao}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const conteudo = (await resposta.json().catch(() => ({}))) as { error?: string };
  if (!resposta.ok) {
    throw new Error(`${funcao} respondeu ${resposta.status}: ${conteudo.error ?? "sem detalhe"}`);
  }
  return conteudo as T;
}

/** Roda um comando; em erro, a mensagem leva o fim da saída de erro, já sem segredos. */
async function rodar(comando: string[], env: Record<string, string> = {}): Promise<string> {
  const processo = Bun.spawn(comando, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [saida, erro, codigo] = await Promise.all([
    new Response(processo.stdout).text(),
    new Response(processo.stderr).text(),
    processo.exited,
  ]);
  if (codigo !== 0) {
    const nome = comando.slice(0, 3).join(" ");
    throw new Error(`${nome} falhou (código ${codigo}): ${(erro || saida).slice(-600)}`);
  }
  return saida;
}

function ambientePostgres(conexao: Conexao): Record<string, string> {
  return {
    PGPASSWORD: conexao.senha,
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: CA_SUPABASE,
    PGAPPNAME: "supabackups",
  };
}

async function sha256(caminho: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const pedaco of createReadStream(caminho)) hasher.update(pedaco as Uint8Array);
  return hasher.digest("hex");
}

async function contarLinhas(caminho: string) {
  const contador = new ContadorCopy();
  const linhas = createInterface({ input: createReadStream(caminho), crlfDelay: Infinity });
  for await (const linha of linhas) contador.linha(linha);
  return contador.resultado();
}

/**
 * Regrava o data.sql sem os blocos COPY vazios (FiltroCopyVazio). Lê e escreve em pedaços,
 * separando só por \n, para não mexer em nenhum outro byte do arquivo.
 */
async function tirarCopyVazios(caminho: string): Promise<number> {
  const filtro = new FiltroCopyVazio();
  const temporario = `${caminho}.filtrado`;
  const saida = Bun.file(temporario).writer();
  const escrever = (linhas: string[]) => {
    for (const linha of linhas) saida.write(`${linha}\n`);
  };
  const decodificador = new TextDecoder();
  let resto = "";
  for await (const pedaco of createReadStream(caminho)) {
    resto += decodificador.decode(pedaco as Uint8Array, { stream: true });
    const linhas = resto.split("\n");
    resto = linhas.pop() ?? "";
    for (const linha of linhas) escrever(filtro.linha(linha));
  }
  resto += decodificador.decode();
  escrever(filtro.fim());
  if (resto) saida.write(resto);
  await saida.end();
  await rename(temporario, caminho);
  return filtro.omitidos;
}

/**
 * supabase db dump com o usuário de leitura. O script da CLI faz `SET ROLE postgres`
 * (--role "postgres"), que o supabackups_leitura não pode. Então a CLI só gera o script
 * (--dry-run), com os filtros da Supabase, e ele roda aqui sem essa linha, com o pg_dump local,
 * a senha pelo ambiente e TLS conferido com o certificado raiz da Supabase.
 */
async function despejar(
  conexao: Conexao,
  pasta: string,
  opcoes: string[],
  destino: string,
): Promise<void> {
  const script = await rodar([
    "supabase",
    "db",
    "dump",
    `--remote=${conexao.url}`,
    ...opcoes,
    "--dry-run",
  ]);
  const arquivo = join(pasta, "dump.sh");
  await writeFile(arquivo, ajustarScript(script), { mode: 0o700 });
  try {
    const processo = Bun.spawn(["bash", arquivo], {
      stdout: Bun.file(destino),
      stderr: "pipe",
      env: { ...process.env, ...ambientePostgres(conexao) },
    });
    const [erro, codigo] = await Promise.all([
      new Response(processo.stderr).text(),
      processo.exited,
    ]);
    if (codigo !== 0) throw new Error(`pg_dump falhou (código ${codigo}): ${erro.slice(-600)}`);
  } finally {
    await rm(arquivo, { force: true });
  }
}

/** Envia o arquivo pelo link assinado (PUT). O painel confere o tamanho depois. */
async function enviar(arquivo: string, url: string): Promise<void> {
  const resposta = await fetch(url, { method: "PUT", body: Bun.file(arquivo) });
  if (!resposta.ok) {
    throw new Error(`O armazenamento recusou o envio (HTTP ${resposta.status}).`);
  }
}

// ---------------------------------------------------------------------------
// Tabelas em Parquet (Explorador de backup)
// ---------------------------------------------------------------------------

interface ArquivoTabela {
  /** Caminho no armazenamento, escolhido pelo painel (worker-envios). */
  caminho: string;
  /** Tamanho do arquivo criptografado (.parquet.age). */
  bytes: number;
  sha256: string;
}

interface TabelaNoManifesto extends TabelaContada {
  colunas: ColunaParquet[];
  /** Colunas da chave primária, na ordem da chave; [] se a tabela não tem (ou o catálogo falhou). */
  chavePrimaria: string[];
  /** null: tabela vazia (não gera arquivo) ou exportação que falhou (com erro). */
  arquivo: ArquivoTabela | null;
  erro?: string;
}

interface Bloco {
  schema: string;
  tabela: string;
  colunas: string[];
  linhas: number;
  ndjson: string;
  /** O cabeçalho ou alguma linha do bloco não pôde ser lida. */
  invalido: boolean;
}

/** Linhas do arquivo, separadas só por \n. */
async function* linhasDe(caminho: string): AsyncGenerator<string> {
  const decodificador = new TextDecoder();
  let resto = "";
  for await (const pedaco of createReadStream(caminho)) {
    resto += decodificador.decode(pedaco as Uint8Array, { stream: true });
    const linhas = resto.split("\n");
    resto = linhas.pop() ?? "";
    yield* linhas;
  }
  resto += decodificador.decode();
  if (resto) yield resto;
}

/** Cada bloco COPY do data.sql (já sem os vazios) vira um NDJSON com os campos em texto. */
async function separarBlocos(dataSql: string, pasta: string): Promise<Bloco[]> {
  const blocos: Bloco[] = [];
  let atual: { bloco: Bloco; saida: ReturnType<ReturnType<typeof Bun.file>["writer"]> } | null =
    null;
  for await (const linha of linhasDe(dataSql)) {
    if (atual) {
      if (linha === "\\.") {
        await atual.saida.end();
        blocos.push(atual.bloco);
        atual = null;
        continue;
      }
      atual.bloco.linhas++;
      if (!atual.bloco.invalido) {
        try {
          atual.saida.write(`${linhaCopyParaJson(linha, atual.bloco.colunas.length)}\n`);
        } catch {
          atual.bloco.invalido = true;
        }
      }
      continue;
    }
    if (linha.startsWith("COPY ") && linha.endsWith(" FROM stdin;")) {
      const cabecalho = lerCabecalhoCopy(linha);
      const separado = separarIdentificador(linha.slice(5).split(" ")[0] ?? "");
      const ndjson = join(pasta, `${blocos.length}.ndjson`);
      atual = {
        bloco: {
          schema: cabecalho?.schema ?? separado.schema,
          tabela: cabecalho?.tabela ?? separado.tabela,
          colunas: cabecalho?.colunas ?? [],
          linhas: 0,
          ndjson,
          invalido: !cabecalho || cabecalho.colunas.length === 0,
        },
        saida: Bun.file(ndjson).writer(),
      };
    }
  }
  if (atual) {
    await atual.saida.end();
    atual.bloco.invalido = true;
    blocos.push(atual.bloco);
  }
  return blocos;
}

/**
 * Roda o DuckDB só com o SQL gerado aqui. Em erro, a mensagem do DuckDB pode citar valores das
 * tabelas: ela é descartada, e só o código de saída importa.
 */
async function duckdb(pasta: string, sql: string): Promise<string> {
  const preparo = `SET temp_directory = ${literal(join(pasta, "duckdb.tmp"))}; SET preserve_insertion_order = false;`;
  const processo = Bun.spawn(["duckdb", "-batch", "-noheader", "-list", "-c", `${preparo} ${sql}`], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [saida, codigo] = await Promise.all([
    new Response(processo.stdout).text(),
    processo.exited,
  ]);
  if (codigo !== 0) throw new Error("duckdb falhou");
  return saida;
}

const FALHA_PARQUET = "Não foi possível exportar esta tabela em Parquet; ela está só no dump SQL.";

/** Converte um bloco para Parquet (tipado; se falhar, tudo em texto) e criptografa com age. */
async function converterBloco(
  bloco: Bloco,
  catalogo: Map<string, ColunaCatalogo> | undefined,
  pasta: string,
  chaveAge: string,
): Promise<{ colunas: ColunaParquet[]; cifrado: string | null; erro?: string }> {
  const parquet = bloco.ndjson.replace(/\.ndjson$/, ".parquet");
  const cifrado = `${parquet}.age`;
  let plano = planoParquet(bloco.colunas, catalogo, bloco.ndjson, parquet);
  try {
    if (bloco.invalido) return { colunas: plano.colunas, cifrado: null, erro: FALHA_PARQUET };
    try {
      await duckdb(pasta, plano.sql);
    } catch {
      await rm(parquet, { force: true });
      plano = planoParquet(bloco.colunas, catalogo, bloco.ndjson, parquet, true);
      await duckdb(pasta, plano.sql);
    }
    const contagem = Number(
      (await duckdb(pasta, `SELECT count(*) FROM read_parquet(${literal(parquet)});`)).trim(),
    );
    if (contagem !== bloco.linhas) {
      return { colunas: plano.colunas, cifrado: null, erro: FALHA_PARQUET };
    }
    await rodar(["age", "-r", chaveAge, "-o", cifrado, parquet]);
    return { colunas: plano.colunas, cifrado };
  } catch {
    await rm(cifrado, { force: true });
    return { colunas: plano.colunas, cifrado: null, erro: FALHA_PARQUET };
  } finally {
    // O Parquet e o NDJSON em texto não ficam no disco.
    await Promise.all([rm(parquet, { force: true }), rm(bloco.ndjson, { force: true })]);
  }
}

/** Roda `tarefa` para cada item, com no máximo `limite` ao mesmo tempo. */
async function emParalelo<T>(itens: T[], limite: number, tarefa: (item: T) => Promise<void>) {
  let proximo = 0;
  const trabalhador = async () => {
    while (proximo < itens.length) {
      const item = itens[proximo++] as T;
      await tarefa(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, trabalhador));
}

interface Envio {
  schema: string;
  tabela: string;
  caminho: string;
  url: string;
}

/**
 * Exporta cada tabela com linhas em Parquet, criptografa arquivo a arquivo e envia pelos links
 * que o painel entrega (worker-envios). Nada aqui derruba o backup: o dump SQL é o arquivo de
 * restauração, e a tabela que falhar fica no manifesto com o erro e sem arquivo.
 */
async function exportarTabelas(
  token: string,
  job: Job & { envio: NonNullable<Job["envio"]> },
  conexao: Conexao,
  dataSql: string,
  pasta: string,
  chaveAge: string,
  contadas: TabelaContada[],
): Promise<TabelaNoManifesto[]> {
  let catalogo = new Map<string, Map<string, ColunaCatalogo>>();
  try {
    catalogo = agruparCatalogo(await psql(conexao, CONSULTA_CATALOGO, COLUNAS_CATALOGO));
  } catch (erro) {
    console.log(`  catálogo indisponível, as tabelas saem só como texto: ${erroLimpo(erro)}`);
  }
  let chaves = new Map<string, string[]>();
  try {
    chaves = agruparChaves(await psql(conexao, CONSULTA_CHAVES, COLUNAS_CHAVES));
  } catch (erro) {
    console.log(`  chaves primárias indisponíveis: ${erroLimpo(erro)}`);
  }
  const pastaTabelas = join(pasta, "tabelas");
  await mkdir(pastaTabelas, { recursive: true });

  const resultado = new Map<string, TabelaNoManifesto>();
  for (const t of contadas) {
    const colunasDoCatalogo = catalogo.get(chaveTabela(t.schema, t.tabela));
    const colunas = [...(colunasDoCatalogo?.keys() ?? [])].map(
      (nome, i) => tipoParquet(nome, colunasDoCatalogo?.get(nome), `c${i}`).coluna,
    );
    const chavePrimaria = chaves.get(chaveTabela(t.schema, t.tabela)) ?? [];
    resultado.set(chaveTabela(t.schema, t.tabela), { ...t, colunas, chavePrimaria, arquivo: null });
  }

  let blocos: Bloco[] = [];
  try {
    blocos = await separarBlocos(dataSql, pastaTabelas);
  } catch (erro) {
    console.log(`  não foi possível separar as tabelas: ${erroLimpo(erro)}`);
  }
  const prontos: { chave: string; cifrado: string }[] = [];
  for (const bloco of blocos) {
    const chave = chaveTabela(bloco.schema, bloco.tabela);
    const convertido = await converterBloco(bloco, catalogo.get(chave), pasta, chaveAge);
    const tabela = resultado.get(chave);
    if (!tabela) continue;
    tabela.colunas = convertido.colunas;
    if (convertido.erro) tabela.erro = convertido.erro;
    if (convertido.cifrado) prontos.push({ chave, cifrado: convertido.cifrado });
  }

  const envios = new Map<string, Envio>();
  for (let i = 0; i < prontos.length; i += 500) {
    const lote = prontos.slice(i, i + 500).map((p) => resultado.get(p.chave) as TabelaNoManifesto);
    const resposta = await painel<{ envios: Envio[] }>(token, "worker-envios", {
      execucaoId: job.execucaoId,
      caminho: job.envio.caminho,
      tabelas: lote.map((t) => ({ schema: t.schema, tabela: t.tabela })),
    });
    for (const envio of resposta.envios) {
      mascarar(envio.url);
      envios.set(chaveTabela(envio.schema, envio.tabela), envio);
    }
  }

  await emParalelo(prontos, 4, async ({ chave, cifrado }) => {
    const tabela = resultado.get(chave) as TabelaNoManifesto;
    const envio = envios.get(chave);
    try {
      if (!envio) throw new Error("sem link de envio");
      const bytes = (await stat(cifrado)).size;
      const hash = await sha256(cifrado);
      await enviar(cifrado, envio.url);
      tabela.arquivo = { caminho: envio.caminho, bytes, sha256: hash };
    } catch {
      tabela.erro = "O arquivo Parquet desta tabela não foi enviado; ela está só no dump SQL.";
    } finally {
      await rm(cifrado, { force: true });
    }
  });
  await rm(pastaTabelas, { recursive: true, force: true });
  return [...resultado.values()];
}

/** O painel reprovou a conferência e já registrou a falha: a action só pula o dump. */
class ConferenciaReprovada extends Error {}

/**
 * Repete antes do dump as duas consultas fixas do teste de conexão (PRD, Usuário de leitura,
 * Conferência). O painel avalia os critérios; reprovado, ele marca a falha e o projeto volta a
 * precisar de um teste aprovado.
 */
async function conferirAntesDoDump(token: string, job: Job, conexao: Conexao): Promise<void> {
  const papel = await psql(conexao, CONSULTA_PAPEL, COLUNAS_PAPEL);
  const escrita = await psql(conexao, CONSULTA_ESCRITA, ["tabela"]);
  const resposta = await painel<{ ok: boolean; erro?: string }>(token, "worker-resultado", {
    tipo: "conferencia",
    execucaoId: job.execucaoId,
    papel: papel[0] ?? null,
    escrita,
  });
  if (!resposta.ok) {
    throw new ConferenciaReprovada(resposta.erro ?? "A conexão não passou na conferência.");
  }
}

async function backup(
  token: string,
  job: Job,
  conexao: Conexao,
  chaveAge: string,
  storage: ReturnType<typeof storageDoJob>,
) {
  if (!job.envio) throw new Error("O painel não mandou o link de envio deste backup.");
  await conferirAntesDoDump(token, job, conexao);
  mascarar(job.envio.url);
  const inicio = new Date();
  const pasta = join(TEMP, `supabackups-${job.execucaoId}`);
  await rm(pasta, { recursive: true, force: true });
  await mkdir(pasta, { recursive: true });
  try {
    const arquivos = {
      roles: join(pasta, "roles.sql"),
      schema: join(pasta, "schema.sql"),
      data: join(pasta, "data.sql"),
      manifesto: join(pasta, "manifest.json"),
    };
    await despejar(conexao, pasta, ["--role-only"], arquivos.roles);
    await despejar(conexao, pasta, ["--keep-comments"], arquivos.schema);
    await despejar(conexao, pasta, ["--data-only", "--use-copy"], arquivos.data);

    // Conta antes de filtrar: as tabelas vazias continuam no manifesto, com 0 linhas.
    const tabelas = await contarLinhas(arquivos.data);
    const copyVaziosOmitidos = await tirarCopyVazios(arquivos.data);
    const envio = job.envio;
    const tabelasExportadas = await exportarTabelas(
      token,
      { ...job, envio },
      conexao,
      arquivos.data,
      pasta,
      chaveAge,
      tabelas,
    );
    const comArquivo = tabelasExportadas.filter((t) => t.arquivo);
    const tamanhoTabelasBytes = comArquivo.reduce((soma, t) => soma + (t.arquivo?.bytes ?? 0), 0);
    const falhasParquet = tabelasExportadas.filter((t) => t.erro).length;
    const cabecalho = (await readFile(arquivos.schema, "utf8")).slice(0, 4000);
    const versaoCli = (await rodar(["supabase", "--version"])).trim();
    const versaoPgDump = (await rodar(["pg_dump", "--version"])).trim();
    const resumoArquivos: Record<string, { bytes: number; sha256: string }> = {};
    for (const nome of ["roles.sql", "schema.sql", "data.sql"]) {
      const caminho = join(pasta, nome);
      resumoArquivos[nome] = { bytes: (await stat(caminho)).size, sha256: await sha256(caminho) };
    }
    const manifesto = {
      formato: 2,
      projeto: { ref: job.ref, nome: job.nome },
      criadoEm: inicio.toISOString(),
      versaoPostgres: versaoDoDump(cabecalho),
      imagemPostgres: null,
      versaoCli,
      versaoPgDump,
      qtdTabelas: tabelas.length,
      totalLinhas: tabelas.reduce((soma, t) => soma + t.linhas, 0),
      copyVaziosOmitidos,
      arquivos: resumoArquivos,
      tamanhoTabelasBytes,
      tabelas: tabelasExportadas,
    };
    await writeFile(arquivos.manifesto, JSON.stringify(manifesto, null, 2));

    // Arquivos do Storage (incremental, nomes opacos); a lista com os nomes vai no pacote.
    let resumoStorage: ResumoDoStorage | null = null;
    const comStorage = storage !== null;
    if (storage && "erro" in storage) {
      resumoStorage = {
        situacao: "falha",
        buckets: 0,
        arquivos: 0,
        bytes: 0,
        novos: 0,
        falhas: 0,
        erro: storage.erro,
      };
      await writeFile(join(pasta, "storage.json"), JSON.stringify({ formato: 1, erro: storage.erro }));
    } else if (storage) {
      const pastaStorage = join(pasta, "storage");
      await mkdir(pastaStorage, { recursive: true });
      const { resumo, itens } = await copiarStorage(storage.segredo, {
        consultar: (sql) =>
          rodar(
            ["psql", conexao.urlSemSenha, "-X", "-A", "-t", "-c", sql],
            ambientePostgres(conexao),
          ),
        painel: (corpo) =>
          painel(token, "worker-storage", { ...corpo, execucaoId: job.execucaoId }),
        criptografar: async (entrada, saida) => {
          await rodar(["age", "-r", chaveAge, "-o", saida, entrada]);
        },
        pasta: pastaStorage,
        log: (mensagem) => console.log(mensagem),
        erroLimpo,
      });
      await rm(pastaStorage, { recursive: true, force: true });
      resumoStorage = resumo;
      await writeFile(
        join(pasta, "storage.json"),
        JSON.stringify({ formato: 1, criadoEm: new Date().toISOString(), resumo, arquivos: itens }),
      );
      console.log(
        `  storage: ${resumo.situacao}, ${resumo.arquivos} arquivo(s), ${resumo.novos} novo(s)` +
          (resumo.falhas > 0 ? `, ${resumo.falhas} sem copiar` : "") +
          (resumo.erro ? `: ${resumo.erro}` : ""),
      );
    }

    const pacote = join(pasta, "backup.tar.gz");
    const cifrado = join(pasta, "backup.tar.gz.age");
    await rodar([
      "tar",
      "-czf",
      pacote,
      "-C",
      pasta,
      "roles.sql",
      "schema.sql",
      "data.sql",
      "manifest.json",
      ...(comStorage ? ["storage.json"] : []),
    ]);
    await rodar(["age", "-r", chaveAge, "-o", cifrado, pacote]);
    await rm(pacote, { force: true });
    const tamanho = (await stat(cifrado)).size;
    const hash = await sha256(cifrado);
    await enviar(cifrado, job.envio.url);

    // Teste de restauração com os .sql ainda em texto, depois do envio (o backup já vale mesmo
    // se o teste falhar). Sem o pedido do painel, não roda.
    const validacao = job.testarRestauracao
      ? await testarRestauracao(
          rodar,
          pasta,
          tabelas,
          manifesto.versaoPostgres,
          (mensagem) => limparErro(mensagem, segredosConhecidos),
          mascarar,
        )
      : null;
    if (validacao) {
      console.log(
        `  teste de restauração: ${validacao.situacao}` +
          (validacao.imagem
            ? ` (supabase/postgres:${validacao.imagem}, ${validacao.duracaoS} s)`
            : "") +
          (validacao.divergencias.length > 0
            ? `, ${validacao.divergencias.length} tabela(s) com divergência`
            : "") +
          (validacao.erro ? `: ${validacao.erro}` : ""),
      );
    }
    // Os .sql em texto não ficam no disco além do necessário.
    await Promise.all(
      [arquivos.roles, arquivos.schema, arquivos.data].map((f) => rm(f, { force: true })),
    );

    const resultado = await painel<{ classe: string; apagados: number }>(
      token,
      "worker-resultado",
      {
        tipo: "sucesso",
        execucaoId: job.execucaoId,
        backup: {
          caminhoR2: job.envio.caminho,
          tamanhoBytes: tamanho,
          sha256: hash,
          versaoPostgres: manifesto.versaoPostgres,
          imagemPostgres: null,
          versaoCli,
          qtdTabelas: manifesto.qtdTabelas,
          totalLinhas: manifesto.totalLinhas,
          tamanhoTabelasBytes,
          manifesto: {
            formato: manifesto.formato,
            tabelas: tabelasExportadas,
            arquivos: resumoArquivos,
            copyVaziosOmitidos,
          },
          ...(validacao ? { validacao } : {}),
          ...(resumoStorage ? { storage: resumoStorage } : {}),
        },
      },
    );
    console.log(
      `✓ ${job.nome} (${job.ref}): ${tamanho} bytes, ${manifesto.qtdTabelas} tabelas, ` +
        `${comArquivo.length} em Parquet (${tamanhoTabelasBytes} bytes` +
        `${falhasParquet > 0 ? `, ${falhasParquet} só no dump SQL` : ""}), classe ${resultado.classe}` +
        (resultado.apagados > 0 ? `, ${resultado.apagados} backup(s) antigo(s) apagado(s)` : ""),
    );
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}

/** Consultas fixas do teste de conexão (PRD, Usuário de leitura, Conferência). Só leem. */
const CONSULTA_PAPEL = `select current_user, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
  current_setting('server_version'), pg_database_size(current_database()),
  current_setting('default_transaction_read_only')
from pg_catalog.pg_roles r where r.rolname = current_user`;
const COLUNAS_PAPEL = [
  "usuario",
  "rolsuper",
  "rolcreaterole",
  "rolcreatedb",
  "versao",
  "tamanho",
  "somente_leitura",
];
const CONSULTA_ESCRITA = `select n.nspname || '.' || c.relname
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p', 'v', 'm', 'f')
  and n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg\\_toast%' and n.nspname not like 'pg\\_temp%'
  and (has_table_privilege(c.oid, 'INSERT') or has_table_privilege(c.oid, 'UPDATE')
    or has_table_privilege(c.oid, 'DELETE') or has_table_privilege(c.oid, 'TRUNCATE'))
order by 1
limit 6`;

async function psql(conexao: Conexao, consulta: string, colunas: string[]) {
  const saida = await rodar(
    ["psql", conexao.urlSemSenha, "-X", "-A", "-t", "-F", SEPARADOR_PSQL, "-c", consulta],
    ambientePostgres(conexao),
  );
  return lerLinhasPsql(saida, colunas);
}

async function testarConexao(
  token: string,
  job: Job,
  conexao: Conexao,
  storage: ReturnType<typeof storageDoJob>,
) {
  const papel = await psql(conexao, CONSULTA_PAPEL, COLUNAS_PAPEL);
  const escrita = await psql(conexao, CONSULTA_ESCRITA, ["tabela"]);
  const testeStorage = !storage
    ? null
    : "erro" in storage
      ? { ok: false, erro: storage.erro }
      : await testarChaves(storage.segredo);
  if (testeStorage) {
    console.log(
      `  chaves do Storage: ${testeStorage.ok ? "aprovadas" : `recusadas (${testeStorage.erro})`}`,
    );
  }
  const resposta = await painel<{ ok: boolean }>(token, "worker-resultado", {
    tipo: "teste",
    execucaoId: job.execucaoId,
    papel: papel[0] ?? null,
    escrita,
    ...(testeStorage ? { storage: testeStorage } : {}),
  });
  console.log(
    `${resposta.ok ? "✓" : "✗"} teste de conexão ${job.nome} (${job.ref}): ${resposta.ok ? "aprovado" : "reprovado"}`,
  );
  if (!resposta.ok) process.exitCode = 1;
}

async function restaurar(token: string, segredos: Record<string, string>, job: Job) {
  if (!job.restauracao) throw new Error("O painel não mandou os dados da restauração.");
  console.log(`Restaurando um backup de ${job.nome} (${job.ref}) em ${job.restauracao.destinoRef}`);
  const validacao = await restaurarNoDestino(
    segredos,
    job.execucaoId,
    job.secret,
    job.restauracao,
    TEMP,
    { rodar, mascarar, ambientePostgres, tirarCopyVazios, log: (texto) => console.log(texto) },
  );
  const resposta = await painel<{ ok: boolean }>(token, "worker-resultado", {
    tipo: "restauracao",
    execucaoId: job.execucaoId,
    validacao,
  });
  console.log(
    `${resposta.ok ? "✓" : "✗"} restauração em ${job.restauracao.destinoRef}: ` +
      (validacao.situacao === "ok"
        ? `${validacao.tabelas} tabelas conferidas com o manifesto (${validacao.duracaoS} s)`
        : `${validacao.divergencias.length} tabela(s) com contagem diferente do manifesto`),
  );
  if (!resposta.ok) process.exitCode = 1;
}

/**
 * Migração entre projetos: dump da origem e comando padrão no destino, na mesma execução. Os
 * .sql ficam só na pasta temporária do runner, apagada no fim.
 */
async function migrar(
  token: string,
  segredos: Record<string, string>,
  job: Job,
  origem: Conexao,
) {
  if (!job.migracao) throw new Error("O painel não mandou os dados da migração.");
  const destino = conexaoDoDestino(
    segredos,
    job.migracao.secretDestino,
    job.migracao.destinoRef,
    mascarar,
  );
  console.log(`Migrando ${job.nome} (${job.ref}) para ${job.migracao.destinoRef}`);
  const inicio = Date.now();
  const pasta = join(TEMP, `supabackups-migrar-${job.execucaoId}`);
  await rm(pasta, { recursive: true, force: true });
  await mkdir(pasta, { recursive: true, mode: 0o700 });
  try {
    const data = join(pasta, "data.sql");
    await despejar(origem, pasta, ["--role-only"], join(pasta, "roles.sql"));
    await despejar(origem, pasta, ["--keep-comments"], join(pasta, "schema.sql"));
    await despejar(origem, pasta, ["--data-only", "--use-copy"], data);
    const tabelas = await contarLinhas(data);
    const omitidos = await tirarCopyVazios(data);
    console.log(
      `  dump da origem: ${tabelas.length} tabelas${omitidos > 0 ? `, ${omitidos} COPY vazios omitidos` : ""}`,
    );
    const validacao = await aplicarNoDestino(
      destino,
      pasta,
      tabelas,
      { rodar, mascarar, ambientePostgres, tirarCopyVazios, log: (texto) => console.log(texto) },
      inicio,
    );
    const resposta = await painel<{ ok: boolean }>(token, "worker-resultado", {
      tipo: "restauracao",
      execucaoId: job.execucaoId,
      validacao,
    });
    console.log(
      `${resposta.ok ? "✓" : "✗"} migração para ${job.migracao.destinoRef}: ` +
        (validacao.situacao === "ok"
          ? `${validacao.tabelas} tabelas com as mesmas linhas da origem (${validacao.duracaoS} s)`
          : `${validacao.divergencias.length} tabela(s) com contagem diferente da origem`),
    );
    if (!resposta.ok) process.exitCode = 1;
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}

async function guardarAbertas(ids: string[]): Promise<void> {
  await writeFile(ARQUIVO_ABERTAS, JSON.stringify(ids));
}

async function executar(): Promise<void> {
  const segredos = lerSegredos(process.env["SUPABACKUPS_SEGREDOS"]);
  const token = tokenDoWorker(segredos);
  const execucaoId = process.env["SUPABACKUPS_EXECUCAO_ID"]?.trim() || undefined;
  const projetoId = process.env["SUPABACKUPS_PROJETO_ID"]?.trim() || undefined;

  const { chavePublicaAge, jobs } = await painel<RespostaJobs>(token, "worker-jobs", {
    ...(execucaoId ? { execucaoId } : projetoId ? { projetoId } : {}),
  });
  for (const job of jobs) {
    if (job.envio) mascarar(job.envio.url);
    if (job.restauracao) mascarar(job.restauracao.url);
  }
  console.log(`${jobs.length} job(s) nesta execução.`);

  const abertas = jobs.map((j) => j.execucaoId);
  await guardarAbertas(abertas);
  let falhas = 0;
  for (const job of jobs) {
    try {
      await painel(token, "worker-resultado", {
        tipo: "inicio",
        execucaoId: job.execucaoId,
        githubRunId: Number(process.env["GITHUB_RUN_ID"] ?? 0),
      });
      if (job.tipo === "restauracao") {
        await restaurar(token, segredos, job);
        abertas.splice(abertas.indexOf(job.execucaoId), 1);
        await guardarAbertas(abertas);
        continue;
      }
      const conexao = lerConexao(
        segredo(segredos, job.secret, "Grave a connection string do projeto no painel."),
        job.ref,
      );
      mascarar(conexao.url);
      mascarar(conexao.senha);
      mascarar(encodeURIComponent(conexao.senha));
      if (job.tipo === "teste_conexao") {
        await testarConexao(token, job, conexao, storageDoJob(segredos, job));
      } else if (job.tipo === "migracao") {
        await migrar(token, segredos, job, conexao);
      } else {
        if (!chavePublicaAge || !CHAVE_AGE.test(chavePublicaAge)) {
          throw new Error("A organização ainda não tem a chave pública age. Gere a chave no painel.");
        }
        await backup(token, job, conexao, chavePublicaAge, storageDoJob(segredos, job));
      }
    } catch (erro) {
      falhas++;
      const mensagem = erro instanceof ConexaoInvalida ? erro.message : erroLimpo(erro);
      console.log(`✗ ${job.nome} (${job.ref}): ${mensagem}`);
      // A conferência reprovada já foi registrada pelo painel.
      if (erro instanceof ConferenciaReprovada) {
        abertas.splice(abertas.indexOf(job.execucaoId), 1);
        await guardarAbertas(abertas);
        continue;
      }
      await painel(token, "worker-resultado", {
        tipo: "falha",
        execucaoId: job.execucaoId,
        erro: mensagem,
      }).catch((e) => console.log(`  não foi possível registrar a falha: ${erroLimpo(e)}`));
    }
    abertas.splice(abertas.indexOf(job.execucaoId), 1);
    await guardarAbertas(abertas);
  }
  if (falhas > 0) process.exitCode = 1;
}

/** Passo final (if: always()): o que não terminou, por erro ou cancelamento, vira falha. */
async function encerrar(): Promise<void> {
  const ids = JSON.parse(await readFile(ARQUIVO_ABERTAS, "utf8").catch(() => "[]")) as string[];
  if (ids.length === 0) return;
  const token = tokenDoWorker(lerSegredos(process.env["SUPABACKUPS_SEGREDOS"]));
  await painel(token, "worker-resultado", { tipo: "encerrar", execucaoIds: ids });
  console.log(`${ids.length} execução(ões) encerrada(s) como falha.`);
}

// Só roda como script (bun src/acao.ts); importada, expõe as partes testáveis.
if (import.meta.main) {
  (process.argv.includes("--encerrar") ? encerrar() : executar()).catch((erro: unknown) => {
    console.log(`Erro: ${erroLimpo(erro)}`);
    process.exitCode = 1;
  });
}

export { converterBloco, separarBlocos };
