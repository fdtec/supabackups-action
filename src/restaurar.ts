/**
 * Restauração pelo GitHub do cliente (PRD, Roadmap, fase 3; recurso restauracao_github do
 * plano). Roda no runner do cliente quando o painel cria uma execução do tipo restauracao.
 *
 * A chave privada age e a connection string do destino (Session Pooler, usuário postgres do
 * projeto de destino) vêm de dois secrets temporários do repositório, gravados selados pelo
 * navegador e apagados pelo painel no fim. O pacote é baixado pelo link assinado do painel,
 * descriptografado com a chave (gravada num arquivo só do runner e apagada logo depois),
 * restaurado com o comando padrão do PRD (roles, schema, session_replication_role = replica,
 * dados, numa transação só) e conferido: as linhas de cada tabela no destino são comparadas com
 * o manifest.json.
 *
 * Nada do banco vai para o log nem para o painel: só a situação, quantas tabelas e as
 * divergências (nome e contagens). O erro do psql vai só pela primeira linha ERROR.
 *
 * A migração entre projetos (src/acao.ts, migrar) usa as mesmas partes: conexaoDoDestino e
 * aplicarNoDestino, com o dump feito na hora em vez do pacote.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  avaliarRestauracao,
  type Conexao,
  lerChavePrivada,
  lerConexao,
  lerContagens,
  resumoDoErroPsql,
  scriptDeContagem,
  segredo,
  SEPARADOR_PSQL,
  tabelasDoManifesto,
  type TabelaContada,
  type Validacao,
} from "./regras.ts";

export interface PedidoDeRestauracao {
  /** Nome do secret temporário com a chave privada age. */
  secretChave: string;
  /** Ref do projeto de destino: a connection string tem de ser dele. */
  destinoRef: string;
  /** Link assinado de leitura do pacote (.tar.gz.age). */
  url: string;
}

export interface Ferramentas {
  rodar: (comando: string[], env?: Record<string, string>) => Promise<string>;
  mascarar: (valor: string) => void;
  ambientePostgres: (conexao: Conexao) => Record<string, string>;
  tirarCopyVazios: (caminho: string) => Promise<number>;
  log: (texto: string) => void;
  /** Roda o psql e devolve as saídas e o código (nos testes, um psql de mentira). */
  executar?: (comando: string[], env: Record<string, string>) => Promise<Execucao>;
}

interface Execucao {
  saida: string;
  erro: string;
  codigo: number;
}

async function executarProcesso(comando: string[], env: Record<string, string>): Promise<Execucao> {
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
  return { saida, erro, codigo };
}

async function baixar(url: string, destino: string): Promise<void> {
  const resposta = await fetch(url);
  if (!resposta.ok || !resposta.body) {
    throw new Error(`O armazenamento recusou o download do backup (HTTP ${resposta.status}).`);
  }
  const escritor = Bun.file(destino).writer();
  for await (const pedaco of resposta.body) escritor.write(pedaco);
  await escritor.end();
}

/** Roda o psql e, em erro, lança só a primeira linha ERROR. */
async function psqlNoDestino(
  conexao: Conexao,
  argumentos: string[],
  ferramentas: Ferramentas,
): Promise<string> {
  const { saida, erro, codigo } = await (ferramentas.executar ?? executarProcesso)(
    ["psql", conexao.urlSemSenha, "-X", ...argumentos],
    ferramentas.ambientePostgres(conexao),
  );
  if (codigo !== 0) throw new Error(`O comando padrão parou no destino: ${resumoDoErroPsql(erro)}`);
  return saida;
}

/**
 * Connection string do destino, do secret temporário: Session Pooler do ref confirmado no
 * painel, com o usuário postgres. Já mascarada.
 */
export function conexaoDoDestino(
  segredos: Record<string, string>,
  secretDestino: string,
  destinoRef: string,
  mascarar: (valor: string) => void,
): Conexao {
  const conexao = lerConexao(
    segredo(segredos, secretDestino, "Comece de novo pelo painel."),
    destinoRef,
    "postgres",
  );
  mascarar(conexao.url);
  mascarar(conexao.senha);
  mascarar(encodeURIComponent(conexao.senha));
  return conexao;
}

/**
 * Comando padrão no destino, com roles.sql, schema.sql e data.sql da pasta, e a contagem das
 * linhas de cada tabela comparada com as esperadas. Usado pela restauração e pela migração.
 */
export async function aplicarNoDestino(
  conexao: Conexao,
  pasta: string,
  tabelas: TabelaContada[],
  ferramentas: Ferramentas,
  inicio: number,
): Promise<Validacao> {
  await psqlNoDestino(
    conexao,
    [
      "--single-transaction", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse", "-q",
      "-f", join(pasta, "roles.sql"), "-f", join(pasta, "schema.sql"),
      "-c", "SET session_replication_role = replica",
      "-f", join(pasta, "data.sql"),
    ],
    ferramentas,
  );
  ferramentas.log("  comando padrão concluído no destino");
  const script = join(pasta, "contagem.sql");
  await writeFile(script, scriptDeContagem(tabelas));
  const saida = await psqlNoDestino(
    conexao,
    ["-A", "-t", "-F", SEPARADOR_PSQL, "-v", "ON_ERROR_STOP=0", "-f", script],
    ferramentas,
  );
  return avaliarRestauracao(tabelas, lerContagens(saida, tabelas), null, Date.now() - inicio);
}

/**
 * Restaura o backup no projeto de destino e confere as linhas. Lança nos erros antes da
 * conferência (secret, download, chave, comando padrão); a action registra como falha.
 */
export async function restaurarNoDestino(
  segredos: Record<string, string>,
  execucaoId: string,
  secretDestino: string,
  pedido: PedidoDeRestauracao,
  pastaTemporaria: string,
  ferramentas: Ferramentas,
): Promise<Validacao> {
  const { rodar, mascarar, log } = ferramentas;
  const chave = lerChavePrivada(
    segredo(segredos, pedido.secretChave, "Comece a restauração de novo pelo painel."),
  );
  mascarar(chave);
  const conexao = conexaoDoDestino(segredos, secretDestino, pedido.destinoRef, mascarar);

  const inicio = Date.now();
  const pasta = join(pastaTemporaria, `supabackups-restaurar-${execucaoId}`);
  await rm(pasta, { recursive: true, force: true });
  await mkdir(pasta, { recursive: true, mode: 0o700 });
  try {
    const cifrado = join(pasta, "backup.tar.gz.age");
    const pacote = join(pasta, "backup.tar.gz");
    await baixar(pedido.url, cifrado);
    log("  pacote baixado");

    const arquivoChave = join(pasta, "chave.txt");
    await writeFile(arquivoChave, `${chave}\n`, { mode: 0o600 });
    try {
      await rodar(["age", "-d", "-i", arquivoChave, "-o", pacote, cifrado]);
    } catch {
      throw new Error(
        "Não foi possível abrir o backup: a chave privada não confere com ele, ou o arquivo veio incompleto.",
      );
    } finally {
      await rm(arquivoChave, { force: true });
    }
    await rm(cifrado, { force: true });
    await rodar([
      "tar", "-xzf", pacote, "-C", pasta,
      "roles.sql", "schema.sql", "data.sql", "manifest.json",
    ]);
    await rm(pacote, { force: true });
    const tabelas = tabelasDoManifesto(await readFile(join(pasta, "manifest.json"), "utf8"));
    // Backups de antes da v1.2.0 trazem COPY vazios de tabelas que o postgres não escreve.
    const omitidos = await ferramentas.tirarCopyVazios(join(pasta, "data.sql"));
    log(`  pacote aberto: ${tabelas.length} tabelas${omitidos > 0 ? `, ${omitidos} COPY vazios omitidos` : ""}`);
    return await aplicarNoDestino(conexao, pasta, tabelas, ferramentas, inicio);
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}

