/**
 * Partes puras da action: leitura da connection string, escolha do secret, contagem de linhas
 * dos blocos COPY, filtro dos COPY vazios, ajuste do script da Supabase CLI e limpeza de mensagens de erro.
 * Testes em test/regras.test.ts (bun test).
 */

// ---------------------------------------------------------------------------
// Connection string e secrets
// ---------------------------------------------------------------------------

export const USUARIO_LEITURA = "supabackups_leitura";

/** Erro com mensagem que pode ir para o painel (nunca leva a connection string). */
export class ConexaoInvalida extends Error {}

const FORMATO =
  /^postgres(?:ql)?:\/\/([^:/?#\s]+):(.+)@([^@/?#:\s]+):(\d+)\/([^/?#\s]+)(?:\?\S*)?$/;
const HOST_POOLER = /^[a-z0-9-]+\.pooler\.supabase\.com$/;

function decodificar(valor: string): string {
  try {
    return decodeURIComponent(valor);
  } catch {
    return valor;
  }
}

export interface Conexao {
  /** URL normalizada, com usuário e senha codificados, para a Supabase CLI. */
  url: string;
  /** A mesma URL sem a senha, para o psql (a senha vai por PGPASSWORD). */
  urlSemSenha: string;
  senha: string;
  host: string;
}

/**
 * Confere se é a connection string do Session Pooler do próprio projeto, com o usuário de
 * leitura (mesmas regras da tela de cadastro e do PRD), e devolve a URL normalizada. Na
 * restauração pelo GitHub, o usuário é o postgres do projeto de destino.
 */
export function lerConexao(texto: string, ref: string, usuarioBase = USUARIO_LEITURA): Conexao {
  const partes = FORMATO.exec(texto.trim());
  if (!partes) {
    throw new ConexaoInvalida(
      "Connection string inválida. Use o formato postgresql://usuario:senha@host:5432/postgres.",
    );
  }
  const [, usuario = "", senhaBruta = "", host = "", porta = "", banco = ""] = partes;
  const senha = decodificar(senhaBruta);
  if (senha === "" || /^\[.*\]$/.test(senha)) {
    throw new ConexaoInvalida(`Troque [YOUR-PASSWORD] pela senha do usuário ${usuarioBase}.`);
  }
  const hostNormal = host.toLowerCase();
  if (!HOST_POOLER.test(hostNormal)) {
    throw new ConexaoInvalida(
      "Use a connection string do Session Pooler (host terminado em .pooler.supabase.com).",
    );
  }
  if (porta !== "5432") {
    throw new ConexaoInvalida("Use a porta 5432 do Session Pooler, não a 6543.");
  }
  const esperado = `${usuarioBase}.${ref}`;
  if (decodificar(usuario) !== esperado) {
    throw new ConexaoInvalida(`O usuário da connection string deve ser ${esperado}.`);
  }
  const url =
    `postgresql://${encodeURIComponent(esperado)}:${encodeURIComponent(senha)}` +
    `@${hostNormal}:5432/${encodeURIComponent(decodificar(banco))}`;
  const urlSemSenha = `postgresql://${encodeURIComponent(esperado)}@${hostNormal}:5432/${encodeURIComponent(decodificar(banco))}`;
  return { url, urlSemSenha, senha, host: hostNormal };
}

/**
 * Lê o JSON dos secrets do repositório (`toJSON(secrets)` no workflow) e devolve o valor de um
 * deles. O nome vem do painel (ex.: SUPABACKUPS_DB_<REF>).
 */
export function lerSegredos(json: string | undefined): Record<string, string> {
  if (!json?.trim()) {
    throw new Error('Passe os secrets do repositório à action: segredos: ${{ toJSON(secrets) }}.');
  }
  let valor: unknown;
  try {
    valor = JSON.parse(json);
  } catch {
    throw new Error("O input segredos não é um JSON válido. Use ${{ toJSON(secrets) }}.");
  }
  if (!valor || typeof valor !== "object" || Array.isArray(valor)) {
    throw new Error("O input segredos não é um JSON válido. Use ${{ toJSON(secrets) }}.");
  }
  return Object.fromEntries(
    Object.entries(valor).filter((par): par is [string, string] => typeof par[1] === "string"),
  );
}

export function segredo(segredos: Record<string, string>, nome: string, dica: string): string {
  const valor = segredos[nome]?.trim();
  if (!valor) throw new ConexaoInvalida(`O secret ${nome} não está no repositório. ${dica}`);
  return valor;
}

// ---------------------------------------------------------------------------
// Manifesto
// ---------------------------------------------------------------------------

export interface TabelaContada {
  schema: string;
  tabela: string;
  linhas: number;
}

/** Separa `schema.tabela`, com ou sem aspas ("auth"."users", public."Pedidos"). */
export function separarIdentificador(texto: string): { schema: string; tabela: string } {
  const partes: string[] = [];
  let atual = "";
  let aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) {
      if (c === '"' && texto[i + 1] === '"') {
        atual += '"';
        i++;
      } else if (c === '"') {
        aspas = false;
      } else {
        atual += c;
      }
    } else if (c === '"') {
      aspas = true;
    } else if (c === ".") {
      partes.push(atual);
      atual = "";
    } else {
      atual += c;
    }
  }
  partes.push(atual);
  if (partes.length === 1) return { schema: "public", tabela: partes[0] ?? "" };
  return { schema: partes[0] ?? "", tabela: partes.slice(1).join(".") };
}

const INICIO_COPY = /^COPY (.+?)(?: \(.*\))? FROM stdin;$/;

/**
 * Conta as linhas de cada bloco COPY ... FROM stdin; ... \. do data.sql (pg_dump com --use-copy).
 * No formato texto do COPY cada linha é um registro: quebras dentro dos valores viram \n.
 */
export class ContadorCopy {
  private atual: TabelaContada | null = null;
  readonly tabelas: TabelaContada[] = [];

  linha(texto: string): void {
    if (this.atual) {
      if (texto === "\\.") {
        this.tabelas.push(this.atual);
        this.atual = null;
      } else {
        this.atual.linhas++;
      }
      return;
    }
    const inicio = INICIO_COPY.exec(texto);
    if (inicio?.[1]) this.atual = { ...separarIdentificador(inicio[1]), linhas: 0 };
  }

  resultado(): TabelaContada[] {
    return [...this.tabelas].sort(
      (a, b) => a.schema.localeCompare(b.schema) || a.tabela.localeCompare(b.tabela),
    );
  }
}

/**
 * Tira do data.sql os blocos COPY sem nenhuma linha (`COPY ... FROM stdin;` seguido direto de `\.`).
 * Eles não carregam dado, e alguns são de tabelas da plataforma em que o usuário postgres não
 * escreve (ex.: storage.buckets_vectors): o COPY vazio faria o comando padrão de restauração
 * falhar. O manifesto continua listando essas tabelas, com 0 linhas.
 */
export class FiltroCopyVazio {
  private pendente: string | null = null;
  private dentroDoBloco = false;
  omitidos = 0;

  /** Recebe uma linha do data.sql e devolve as linhas que ficam, na ordem. */
  linha(texto: string): string[] {
    if (this.pendente !== null) {
      const inicio = this.pendente;
      this.pendente = null;
      if (texto === "\\.") {
        this.omitidos++;
        return [];
      }
      this.dentroDoBloco = true;
      return [inicio, texto];
    }
    if (this.dentroDoBloco) {
      // Dentro de um bloco, toda linha é dado até o \. (mesmo uma que pareça um COPY).
      if (texto === "\\.") this.dentroDoBloco = false;
      return [texto];
    }
    if (INICIO_COPY.test(texto)) {
      this.pendente = texto;
      return [];
    }
    return [texto];
  }

  /** Fim do arquivo: devolve o que ainda estiver guardado. */
  fim(): string[] {
    const resto = this.pendente === null ? [] : [this.pendente];
    this.pendente = null;
    return resto;
  }
}

/** Versão do Postgres no cabeçalho do pg_dump (schema.sql com --keep-comments). */
export function versaoDoDump(cabecalho: string): string | null {
  return /^-- Dumped from database version (\S+)/m.exec(cabecalho)?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Supabase CLI, psql e mensagens
// ---------------------------------------------------------------------------

/**
 * Ajusta o script que `supabase db dump --dry-run` imprime: tira o `--role "postgres"` (o usuário
 * de leitura não pode assumir esse papel) e a linha `export PGPASSWORD=...` (a senha vai pelo
 * ambiente). Se o formato da CLI mudar, falha em vez de seguir às cegas.
 */
export function ajustarScript(script: string): string {
  const linhas = script.split("\n");
  const ehPapel = (l: string) => /^\s*--role "postgres" \\$/.test(l);
  const ehSenha = (l: string) => l.startsWith("export PGPASSWORD=");
  if (
    !linhas[0]?.startsWith("#!") ||
    linhas.filter(ehPapel).length !== 1 ||
    linhas.filter(ehSenha).length !== 1
  ) {
    throw new Error("O script da Supabase CLI mudou de formato; revise ajustarScript.");
  }
  return linhas.filter((l) => !ehPapel(l) && !ehSenha(l)).join("\n");
}

/** Separador de campos do psql (-A -t -F): o caractere de controle "unit separator". */
export const SEPARADOR_PSQL = "\x1f";

/** Linhas do `psql -A -t -F <SEPARADOR_PSQL>` com os nomes das colunas na ordem da consulta. */
export function lerLinhasPsql(saida: string, colunas: string[]): Record<string, string>[] {
  return saida
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l !== "")
    .map((l) => {
      const valores = l.split(SEPARADOR_PSQL);
      return Object.fromEntries(colunas.map((nome, i) => [nome, valores[i] ?? ""]));
    });
}

/**
 * Tira de uma mensagem de erro qualquer connection string, link assinado e os segredos dados, e
 * encurta. Vai para o log e para o painel.
 */
export function limparErro(mensagem: string, segredos: string[], limite = 500): string {
  let texto = mensagem
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgresql://***")
    .replace(/https?:\/\/\S*X-Amz-\S*/gi, "https://***");
  for (const s of segredos) {
    if (s.length >= 4) texto = texto.split(s).join("***");
  }
  texto = texto.replace(/\s+/g, " ").trim();
  return texto.length > limite ? `${texto.slice(0, limite - 1)}…` : texto;
}

// ---------------------------------------------------------------------------
// Teste automático de restauração (src/restauracao.ts)
// ---------------------------------------------------------------------------

/**
 * Imagem supabase/postgres usada no teste, pela versão principal do banco. Só versões já
 * conferidas com um restore completo entram aqui; as outras ficam "pulado".
 */
export const IMAGENS_DE_TESTE: Record<string, string> = {
  "17": "17.6.1.155",
};

export function imagemParaVersao(versao: string | null): string | null {
  const principal = /^(\d+)/.exec(versao ?? "")?.[1];
  return principal ? (IMAGENS_DE_TESTE[principal] ?? null) : null;
}

export type SituacaoDoTeste = "ok" | "divergencia" | "falha" | "pulado";

export interface Validacao {
  situacao: SituacaoDoTeste;
  imagem: string | null;
  tabelas: number;
  /** Até 20, com o nome da tabela e as duas contagens (null: a tabela não abriu). */
  divergencias: { tabela: string; esperado: number; restaurado: number | null }[];
  erro: string | null;
  duracaoS: number;
}

const MAXIMO_DIVERGENCIAS = 20;

/** Compara as linhas restauradas com as do manifesto. */
export function avaliarRestauracao(
  tabelas: TabelaContada[],
  restauradas: Map<string, number | null>,
  imagem: string | null,
  duracaoMs: number,
): Validacao {
  const divergencias = tabelas
    .map((t) => {
      const nome = `${t.schema}.${t.tabela}`;
      const obtido = restauradas.get(nome);
      return { tabela: nome, esperado: t.linhas, restaurado: obtido === undefined ? null : obtido };
    })
    .filter((d) => d.restaurado !== d.esperado);
  return {
    situacao: divergencias.length === 0 ? "ok" : "divergencia",
    imagem,
    tabelas: tabelas.length,
    divergencias: divergencias.slice(0, MAXIMO_DIVERGENCIAS),
    erro:
      divergencias.length > MAXIMO_DIVERGENCIAS
        ? `${divergencias.length} tabelas com divergência; as primeiras ${MAXIMO_DIVERGENCIAS} estão na lista.`
        : null,
    duracaoS: Math.round(duracaoMs / 1000),
  };
}

// ---------------------------------------------------------------------------
// Restauração pelo GitHub do cliente (src/restaurar.ts)
// ---------------------------------------------------------------------------

const CHAVE_PRIVADA = /^AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}$/;

/** A chave privada age do secret temporário (uma linha AGE-SECRET-KEY-1..., sem comentários). */
export function lerChavePrivada(texto: string): string {
  const linhas = texto
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.toUpperCase().startsWith("AGE-SECRET-KEY-"));
  const chave = linhas.length === 1 ? (linhas[0] ?? "").toUpperCase() : "";
  if (!CHAVE_PRIVADA.test(chave)) {
    throw new ConexaoInvalida("A chave privada gravada para esta restauração não é uma chave age válida.");
  }
  return chave;
}

/** Tabelas e linhas do manifest.json do pacote (o que a restauração tem de reproduzir). */
export function tabelasDoManifesto(json: string): TabelaContada[] {
  let manifesto: unknown;
  try {
    manifesto = JSON.parse(json);
  } catch {
    throw new Error("O manifest.json do pacote não é um JSON válido.");
  }
  const lista = (manifesto as { tabelas?: unknown } | null)?.tabelas;
  if (!Array.isArray(lista)) throw new Error("O manifest.json do pacote não traz as tabelas.");
  return lista.flatMap((item) => {
    const t = item as { schema?: unknown; tabela?: unknown; linhas?: unknown } | null;
    return typeof t?.schema === "string" &&
      typeof t.tabela === "string" &&
      typeof t.linhas === "number" &&
      Number.isInteger(t.linhas) &&
      t.linhas >= 0
      ? [{ schema: t.schema, tabela: t.tabela, linhas: t.linhas }]
      : [];
  });
}

function identificador(nome: string): string {
  return `"${nome.replaceAll('"', '""')}"`;
}

/**
 * Script de contagem das tabelas no destino: uma consulta por tabela, com o índice dela na lista
 * (a que não existir só dá erro naquela linha; o psql roda sem ON_ERROR_STOP).
 */
export function scriptDeContagem(tabelas: TabelaContada[]): string {
  return tabelas
    .map(
      (t, i) =>
        `select ${i}, count(*) from ${identificador(t.schema)}.${identificador(t.tabela)};`,
    )
    .join("\n");
}

/** Lê a saída do script de contagem (-A -t -F SEPARADOR_PSQL): a tabela sem linha fica null. */
export function lerContagens(saida: string, tabelas: TabelaContada[]): Map<string, number | null> {
  const contagens = new Map<string, number | null>(
    tabelas.map((t) => [`${t.schema}.${t.tabela}`, null]),
  );
  for (const linha of saida.split("\n")) {
    const [indice, total] = linha.trim().split(SEPARADOR_PSQL);
    const t = tabelas[Number(indice)];
    if (t && indice !== "" && /^\d+$/.test(total ?? "")) {
      contagens.set(`${t.schema}.${t.tabela}`, Number(total));
    }
  }
  return contagens;
}

/**
 * Só a primeira linha ERROR da saída do psql, sem o caminho da pasta temporária: o detalhe
 * (DETAIL, CONTEXT) pode trazer valores das linhas e não vai para o painel.
 */
export function resumoDoErroPsql(saida: string): string {
  const linha = saida.split("\n").find((l) => l.includes("ERROR:"));
  if (!linha) return "o psql parou sem mensagem de erro";
  return linha.replace(/^psql:\S*\/([^/\s]+\.sql:\d+):/, "$1:").trim();
}

// ---------------------------------------------------------------------------
// Restauração por tabela (src/restaurar.ts, migration 0032 do painel)
// ---------------------------------------------------------------------------

export const SCHEMA_RESTAURADO = /^restaurado_\d{8}_\d{4}$/;

export interface ColunaDoManifesto {
  nome: string;
  /** Tipo declarado (format_type), ex.: numeric(10,2), public.status. */
  tipo: string;
}

/** Colunas de cada tabela do manifest.json, pela chave schema.tabela. */
export function colunasDoManifesto(json: string): Map<string, ColunaDoManifesto[]> {
  const manifesto = JSON.parse(json) as { tabelas?: unknown };
  const colunas = new Map<string, ColunaDoManifesto[]>();
  for (const item of Array.isArray(manifesto.tabelas) ? manifesto.tabelas : []) {
    const t = item as { schema?: unknown; tabela?: unknown; colunas?: unknown } | null;
    if (typeof t?.schema !== "string" || typeof t.tabela !== "string") continue;
    const lista = Array.isArray(t.colunas) ? t.colunas : [];
    colunas.set(
      `${t.schema}.${t.tabela}`,
      lista.flatMap((c) => {
        const coluna = c as { nome?: unknown; tipo?: unknown } | null;
        return typeof coluna?.nome === "string" && coluna.nome
          ? [{ nome: coluna.nome, tipo: typeof coluna.tipo === "string" ? coluna.tipo : "" }]
          : [];
      }),
    );
  }
  return colunas;
}

/**
 * Nome de cada tabela no schema novo: o mesmo nome, ou schema__tabela quando duas tabelas
 * escolhidas têm o mesmo nome em schemas diferentes.
 */
export function nomesNoDestino(tabelas: { schema: string; tabela: string }[]): string[] {
  const vezes = new Map<string, number>();
  for (const t of tabelas) vezes.set(t.tabela, (vezes.get(t.tabela) ?? 0) + 1);
  return tabelas.map((t) => ((vezes.get(t.tabela) ?? 0) > 1 ? `${t.schema}__${t.tabela}` : t.tabela));
}

function aspas(nome: string): string {
  return `"${nome.replaceAll('"', '""')}"`;
}

/**
 * Cria o schema novo (falha se ele já existir: nada é sobrescrito) e cada tabela só com as
 * colunas, nos tipos do backup. Se um tipo não existir no destino, a tabela é criada com todas
 * as colunas em texto. Sem chaves, padrões nem gatilhos: são cópias para conferir e recuperar.
 */
export function scriptDaEstrutura(
  schema: string,
  tabelas: { schema: string; tabela: string; colunas: ColunaDoManifesto[] }[],
  nomes: string[],
): string {
  if (!SCHEMA_RESTAURADO.test(schema)) throw new Error("schema de destino inválido");
  const literal = (sql: string) => `'${sql.replaceAll("'", "''")}'`;
  const linhas = [`create schema ${aspas(schema)};`];
  tabelas.forEach((t, i) => {
    if (t.colunas.length === 0) return;
    const alvo = `${aspas(schema)}.${aspas(nomes[i] ?? t.tabela)}`;
    const tipadas = t.colunas.map((c) => `${aspas(c.nome)} ${c.tipo || "text"}`).join(", ");
    const texto = t.colunas.map((c) => `${aspas(c.nome)} text`).join(", ");
    // O corpo do DO vai entre $sb$; os comandos, como literais com as aspas dobradas.
    const corpo = [
      "begin",
      `  execute ${literal(`create table ${alvo} (${tipadas})`)};`,
      "exception when others then",
      `  execute ${literal(`create table ${alvo} (${texto})`)};`,
      "end",
    ].join("\n");
    if (corpo.includes("$sb$")) throw new Error("nome de coluna inesperado");
    linhas.push(`do $sb$\n${corpo}\n$sb$;`);
  });
  return `${linhas.join("\n")}\n`;
}

const CABECALHO_COPY = /^COPY (.+?)( \((.*)\))? FROM stdin;$/;

/** Colunas da lista do COPY (já com aspas, como o pg_dump escreve), sem as aspas. */
function colunasDoCopy(lista: string): string[] {
  const nomes: string[] = [];
  let atual = "";
  let entreAspas = false;
  for (let i = 0; i < lista.length; i++) {
    const c = lista[i];
    if (c === '"') {
      if (entreAspas && lista[i + 1] === '"') {
        atual += '"';
        i++;
      } else {
        entreAspas = !entreAspas;
      }
    } else if (c === "," && !entreAspas) {
      nomes.push(atual.trim());
      atual = "";
    } else {
      atual += c;
    }
  }
  if (atual.trim()) nomes.push(atual.trim());
  return nomes;
}

/**
 * Passa pelo data.sql e devolve só os blocos COPY das tabelas escolhidas, com o cabeçalho
 * apontando para a tabela no schema novo. Guarda as colunas de cada cabeçalho (para os
 * manifestos antigos, sem colunas).
 */
export class SeletorDeTabelas {
  private estado: "fora" | "copiando" | "pulando" = "fora";
  readonly colunas = new Map<string, string[]>();

  constructor(
    private readonly destinos: Map<string, string>,
    private readonly schema: string,
  ) {}

  linha(texto: string): string[] {
    if (this.estado !== "fora") {
      const copiando = this.estado === "copiando";
      if (texto === "\\.") this.estado = "fora";
      return copiando ? [texto] : [];
    }
    const cabecalho = CABECALHO_COPY.exec(texto);
    if (!cabecalho?.[1]) return [];
    const { schema, tabela } = separarIdentificador(cabecalho[1]);
    const chave = `${schema}.${tabela}`;
    const destino = this.destinos.get(chave);
    if (!destino) {
      this.estado = "pulando";
      return [];
    }
    this.colunas.set(chave, colunasDoCopy(cabecalho[3] ?? ""));
    this.estado = "copiando";
    return [`COPY ${aspas(this.schema)}.${aspas(destino)}${cabecalho[2] ?? ""} FROM stdin;`];
  }
}
