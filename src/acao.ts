/**
 * Action central do Supabackups: roda no GitHub Actions do cliente, nos minutos dele.
 *
 *   bun src/acao.ts             # faz os jobs da execução (rotina, projeto, backup ou teste)
 *   bun src/acao.ts --encerrar  # passo final: o que ficou aberto vira falha no painel
 *
 * Pergunta ao painel (supabackups-worker-jobs, com o token da organização) o que fazer. Para cada
 * projeto, lê a connection string do secret do repositório indicado pelo painel e:
 *   - backup: supabase db dump (roles, schema e dados com COPY), manifest.json com a contagem de
 *     linhas, .tar.gz criptografado com a chave pública age da organização, envio pelo link
 *     assinado que o painel entregou e resultado ao painel, que confere o arquivo e cuida da
 *     retenção;
 *   - teste_conexao: duas consultas fixas de leitura (papel do usuário e tabelas com escrita),
 *     cujo resultado o painel avalia.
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
  lerConexao,
  lerLinhasPsql,
  lerSegredos,
  limparErro,
  segredo,
  SEPARADOR_PSQL,
  versaoDoDump,
} from "./regras.ts";

const CA_SUPABASE = new URL("../supabase-ca-2021.crt", import.meta.url).pathname;
const SECRET_TOKEN = "SUPABACKUPS_WORKER_TOKEN";
const CHAVE_AGE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

interface Job {
  execucaoId: string;
  projetoId: string;
  nome: string;
  ref: string;
  tipo: "backup" | "teste_conexao";
  /** Nome do secret com a connection string (ex.: SUPABACKUPS_DB_<REF>). */
  secret: string;
  /** Só no backup: link assinado de envio (PUT) e o caminho do arquivo no armazenamento. */
  envio?: { url: string; caminho: string };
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

async function backup(token: string, job: Job, conexao: Conexao, chaveAge: string) {
  if (!job.envio) throw new Error("O painel não mandou o link de envio deste backup.");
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
    const cabecalho = (await readFile(arquivos.schema, "utf8")).slice(0, 4000);
    const versaoCli = (await rodar(["supabase", "--version"])).trim();
    const versaoPgDump = (await rodar(["pg_dump", "--version"])).trim();
    const resumoArquivos: Record<string, { bytes: number; sha256: string }> = {};
    for (const nome of ["roles.sql", "schema.sql", "data.sql"]) {
      const caminho = join(pasta, nome);
      resumoArquivos[nome] = { bytes: (await stat(caminho)).size, sha256: await sha256(caminho) };
    }
    const manifesto = {
      formato: 1,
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
      tabelas,
    };
    await writeFile(arquivos.manifesto, JSON.stringify(manifesto, null, 2));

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
    ]);
    // Os .sql em texto não ficam no disco além do necessário.
    await Promise.all(
      [arquivos.roles, arquivos.schema, arquivos.data].map((f) => rm(f, { force: true })),
    );
    await rodar(["age", "-r", chaveAge, "-o", cifrado, pacote]);
    await rm(pacote, { force: true });
    const tamanho = (await stat(cifrado)).size;
    const hash = await sha256(cifrado);
    await enviar(cifrado, job.envio.url);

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
          manifesto: { tabelas, arquivos: resumoArquivos },
        },
      },
    );
    console.log(
      `✓ ${job.nome} (${job.ref}): ${tamanho} bytes, ${manifesto.qtdTabelas} tabelas, classe ${resultado.classe}` +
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

async function testarConexao(token: string, job: Job, conexao: Conexao) {
  const papel = await psql(conexao, CONSULTA_PAPEL, COLUNAS_PAPEL);
  const escrita = await psql(conexao, CONSULTA_ESCRITA, ["tabela"]);
  const resposta = await painel<{ ok: boolean }>(token, "worker-resultado", {
    tipo: "teste",
    execucaoId: job.execucaoId,
    papel: papel[0] ?? null,
    escrita,
  });
  console.log(
    `${resposta.ok ? "✓" : "✗"} teste de conexão ${job.nome} (${job.ref}): ${resposta.ok ? "aprovado" : "reprovado"}`,
  );
  if (!resposta.ok) process.exitCode = 1;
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
  for (const job of jobs) if (job.envio) mascarar(job.envio.url);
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
      const conexao = lerConexao(
        segredo(segredos, job.secret, "Grave a connection string do projeto no painel."),
        job.ref,
      );
      mascarar(conexao.url);
      mascarar(conexao.senha);
      mascarar(encodeURIComponent(conexao.senha));
      if (job.tipo === "teste_conexao") {
        await testarConexao(token, job, conexao);
      } else {
        if (!chavePublicaAge || !CHAVE_AGE.test(chavePublicaAge)) {
          throw new Error("A organização ainda não tem a chave pública age. Gere a chave no painel.");
        }
        await backup(token, job, conexao, chavePublicaAge);
      }
    } catch (erro) {
      falhas++;
      const mensagem = erro instanceof ConexaoInvalida ? erro.message : erroLimpo(erro);
      console.log(`✗ ${job.nome} (${job.ref}): ${mensagem}`);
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

(process.argv.includes("--encerrar") ? encerrar() : executar()).catch((erro: unknown) => {
  console.log(`Erro: ${erroLimpo(erro)}`);
  process.exitCode = 1;
});
