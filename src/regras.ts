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
 * leitura (mesmas regras da tela de cadastro e do PRD), e devolve a URL normalizada.
 */
export function lerConexao(texto: string, ref: string): Conexao {
  const partes = FORMATO.exec(texto.trim());
  if (!partes) {
    throw new ConexaoInvalida(
      "Connection string inválida. Use o formato postgresql://usuario:senha@host:5432/postgres.",
    );
  }
  const [, usuario = "", senhaBruta = "", host = "", porta = "", banco = ""] = partes;
  const senha = decodificar(senhaBruta);
  if (senha === "" || /^\[.*\]$/.test(senha)) {
    throw new ConexaoInvalida("Troque [YOUR-PASSWORD] pela senha do usuário supabackups_leitura.");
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
  const esperado = `${USUARIO_LEITURA}.${ref}`;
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
  imagem: string,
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
