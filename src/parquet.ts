/**
 * Exportação das tabelas em Parquet, para o Explorador de backup do painel (docs/PRD.md, Rotina
 * do backup e Explorador de backup). Partes puras; testes em test/parquet.test.ts.
 *
 * O Parquet sai do próprio data.sql (os blocos COPY do pg_dump), e não de uma segunda leitura do
 * banco: é o mesmo snapshot do dump, então as contagens batem com o manifesto por construção. Cada
 * bloco vira um arquivo NDJSON com todos os campos em texto (c0, c1, ...), e o DuckDB converte
 * para Parquet com o tipo de cada coluna, lido do catálogo do Postgres (só metadados). Tipos sem
 * equivalente em Parquet saem como texto, marcados no manifesto (texto: true).
 */

// ---------------------------------------------------------------------------
// Cabeçalho e campos do COPY
// ---------------------------------------------------------------------------

export interface CabecalhoCopy {
  schema: string;
  tabela: string;
  colunas: string[];
}

/** Lê um identificador (com ou sem aspas) a partir de `inicio`; devolve o nome e onde parou. */
function lerIdentificador(texto: string, inicio: number): { nome: string; fim: number } | null {
  if (texto[inicio] === '"') {
    let nome = "";
    let i = inicio + 1;
    while (i < texto.length) {
      if (texto[i] === '"') {
        if (texto[i + 1] === '"') {
          nome += '"';
          i += 2;
          continue;
        }
        return { nome, fim: i + 1 };
      }
      nome += texto[i];
      i++;
    }
    return null;
  }
  const simples = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(texto.slice(inicio));
  return simples ? { nome: simples[0], fim: inicio + simples[0].length } : null;
}

/**
 * `COPY "public"."pedidos" ("id", "valor") FROM stdin;` ou `COPY public.pedidos (id, valor) FROM
 * stdin;`. Devolve null se a linha não for um cabeçalho de COPY.
 */
export function lerCabecalhoCopy(linha: string): CabecalhoCopy | null {
  if (!linha.startsWith("COPY ") || !linha.endsWith(" FROM stdin;")) return null;
  const primeiro = lerIdentificador(linha, 5);
  if (!primeiro || linha[primeiro.fim] !== ".") return null;
  const segundo = lerIdentificador(linha, primeiro.fim + 1);
  if (!segundo) return null;
  let i = segundo.fim;
  const colunas: string[] = [];
  if (linha.startsWith(" (", i)) {
    i += 2;
    for (;;) {
      const coluna = lerIdentificador(linha, i);
      if (!coluna) return null;
      colunas.push(coluna.nome);
      i = coluna.fim;
      if (linha.startsWith(", ", i)) i += 2;
      else if (linha[i] === ")") {
        i++;
        break;
      } else return null;
    }
  }
  if (linha.slice(i) !== " FROM stdin;") return null;
  return { schema: primeiro.nome, tabela: segundo.nome, colunas };
}

const ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** Um campo do formato texto do COPY: `\N` é nulo; as barras invertidas são desfeitas. */
export function campoCopy(bruto: string): string | null {
  if (bruto === "\\N") return null;
  if (!bruto.includes("\\")) return bruto;
  let saida = "";
  for (let i = 0; i < bruto.length; i++) {
    const c = bruto[i] as string;
    if (c !== "\\" || i === bruto.length - 1) {
      saida += c;
      continue;
    }
    const proximo = bruto[i + 1] as string;
    const octal = /^[0-7]{1,3}/.exec(bruto.slice(i + 1));
    const hexa = proximo === "x" ? /^[0-9A-Fa-f]{1,2}/.exec(bruto.slice(i + 2)) : null;
    if (ESCAPES[proximo] !== undefined) {
      saida += ESCAPES[proximo];
      i++;
    } else if (octal) {
      saida += String.fromCharCode(parseInt(octal[0], 8));
      i += octal[0].length;
    } else if (hexa) {
      saida += String.fromCharCode(parseInt(hexa[0], 16));
      i += 1 + hexa[0].length;
    } else {
      saida += proximo;
      i++;
    }
  }
  return saida;
}

/** Uma linha de dados do COPY vira um objeto JSON { c0, c1, ... } com os campos em texto. */
export function linhaCopyParaJson(linha: string, qtdColunas: number): string {
  const campos = linha.split("\t");
  if (campos.length !== qtdColunas) {
    throw new Error(`linha com ${campos.length} campos; o COPY tem ${qtdColunas} colunas`);
  }
  const objeto: Record<string, string | null> = {};
  campos.forEach((campo, i) => {
    objeto[`c${i}`] = campoCopy(campo);
  });
  return JSON.stringify(objeto);
}

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

/** Coluna como o catálogo do Postgres descreve (domínios já resolvidos para o tipo base). */
export interface ColunaCatalogo {
  nome: string;
  /** Tipo declarado, como o format_type mostra (ex.: numeric(10,2), meu_dominio). */
  tipo: string;
  /** Nome do tipo base em pg_type (ex.: int4, numeric, geometry). */
  base: string;
  /** pg_type.typtype do tipo base: b (base), e (enum), d (domínio aninhado), c, r... */
  categoria: string;
  /** format_type do tipo base com o typmod (ex.: numeric(10,2)). */
  formatoBase: string;
}

/** Coluna como entra no manifesto. */
export interface ColunaParquet {
  nome: string;
  tipo: string;
  tipoParquet: string;
  /** Saiu como texto por não ter equivalente em Parquet (ou porque a conversão falhou). */
  texto: boolean;
}

const DIRETOS: Record<string, string> = {
  bool: "BOOLEAN",
  int2: "SMALLINT",
  int4: "INTEGER",
  int8: "BIGINT",
  float4: "FLOAT",
  float8: "DOUBLE",
  uuid: "UUID",
  date: "DATE",
  timestamp: "TIMESTAMP",
  timestamptz: "TIMESTAMPTZ",
  time: "TIME",
  json: "JSON",
  jsonb: "JSON",
};

/** Tipos que já são texto no Postgres: viram VARCHAR sem a marca de "saiu como texto". */
const TEXTOS = new Set(["text", "varchar", "bpchar", "char", "name", "citext"]);

/**
 * Tipo da coluna no Parquet e a expressão do DuckDB que converte o campo em texto. Sem catálogo
 * (coluna não achada), ou sem equivalente (interval, arrays, geometria, inet, money...), fica texto.
 * O interval fica em texto porque o Parquet não aceita intervalos negativos, e o timetz porque o
 * Parquet guarda só o instante em UTC e perde o fuso escrito (10:00-03 voltaria como 13:00+00).
 */
export function tipoParquet(
  nome: string,
  catalogo: ColunaCatalogo | undefined,
  campo: string,
): { coluna: ColunaParquet; expressao: string } {
  const comoTexto = (texto: boolean) => ({
    coluna: { nome, tipo: catalogo?.tipo ?? "desconhecido", tipoParquet: "VARCHAR", texto },
    expressao: campo,
  });
  if (!catalogo) return comoTexto(true);
  if (TEXTOS.has(catalogo.base) || catalogo.categoria === "e") return comoTexto(false);
  const tipado = (tipo: string, expressao: string) => ({
    coluna: { nome, tipo: catalogo.tipo, tipoParquet: tipo, texto: false },
    expressao,
  });
  if (catalogo.base === "bytea") return tipado("BLOB", `from_hex(substr(${campo}, 3))`);
  if (catalogo.base === "numeric") {
    const decimal = /^numeric\((\d+),(\d+)\)$/.exec(catalogo.formatoBase);
    const [precisao, escala] = [Number(decimal?.[1]), Number(decimal?.[2])];
    if (decimal && precisao >= 1 && precisao <= 38 && escala <= precisao) {
      const tipo = `DECIMAL(${precisao},${escala})`;
      return tipado(tipo, `CAST(${campo} AS ${tipo})`);
    }
    return comoTexto(true);
  }
  const direto = DIRETOS[catalogo.base];
  if (direto) return tipado(direto, `CAST(${campo} AS ${direto})`);
  return comoTexto(true);
}

// ---------------------------------------------------------------------------
// Catálogo e SQL do DuckDB
// ---------------------------------------------------------------------------

/**
 * Colunas de todas as tabelas comuns e particionadas, com o tipo base dos domínios. Só lê o
 * catálogo: nenhum dado das tabelas.
 */
export const CONSULTA_CATALOGO = `select n.nspname, c.relname, a.attname,
  format_type(a.atttypid, a.atttypmod),
  coalesce(b.typname, t.typname),
  coalesce(b.typtype, t.typtype)::text,
  case when b.oid is null then format_type(a.atttypid, a.atttypmod)
       else format_type(b.oid, t.typtypmod) end
from pg_catalog.pg_attribute a
join pg_catalog.pg_class c on c.oid = a.attrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
join pg_catalog.pg_type t on t.oid = a.atttypid
left join pg_catalog.pg_type b on t.typtype = 'd' and b.oid = t.typbasetype
where a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p')
  and n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg\\_%'
order by 1, 2, a.attnum`;

export const COLUNAS_CATALOGO = [
  "schema",
  "tabela",
  "nome",
  "tipo",
  "base",
  "categoria",
  "formatoBase",
];

/**
 * Colunas da chave primária de cada tabela, na ordem da chave. Só lê o catálogo. O Explorador de
 * backup usa a chave para casar as linhas ao comparar dois backups.
 */
export const CONSULTA_CHAVES = `select n.nspname, c.relname, a.attname
from pg_catalog.pg_index i
join pg_catalog.pg_class c on c.oid = i.indrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
cross join lateral unnest(i.indkey) with ordinality as k(attnum, posicao)
join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
where i.indisprimary and c.relkind in ('r', 'p')
  and n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg\\_%'
order by 1, 2, k.posicao`;

export const COLUNAS_CHAVES = ["schema", "tabela", "nome"];

/** Linhas da CONSULTA_CHAVES agrupadas por tabela, com as colunas na ordem da chave. */
export function agruparChaves(linhas: Record<string, string>[]): Map<string, string[]> {
  const porTabela = new Map<string, string[]>();
  for (const l of linhas) {
    const chave = chaveTabela(l["schema"] ?? "", l["tabela"] ?? "");
    const colunas = porTabela.get(chave) ?? [];
    colunas.push(l["nome"] ?? "");
    porTabela.set(chave, colunas);
  }
  return porTabela;
}

export function chaveTabela(schema: string, tabela: string): string {
  return `${schema}\u0000${tabela}`;
}

/** Linhas da CONSULTA_CATALOGO agrupadas por tabela e por nome de coluna. */
export function agruparCatalogo(
  linhas: Record<string, string>[],
): Map<string, Map<string, ColunaCatalogo>> {
  const porTabela = new Map<string, Map<string, ColunaCatalogo>>();
  for (const l of linhas) {
    const chave = chaveTabela(l["schema"] ?? "", l["tabela"] ?? "");
    const colunas = porTabela.get(chave) ?? new Map<string, ColunaCatalogo>();
    const nome = l["nome"] ?? "";
    colunas.set(nome, {
      nome,
      tipo: l["tipo"] ?? "",
      base: l["base"] ?? "",
      categoria: l["categoria"] ?? "",
      formatoBase: l["formatoBase"] ?? "",
    });
    porTabela.set(chave, colunas);
  }
  return porTabela;
}

function identificador(nome: string): string {
  return `"${nome.replace(/"/g, '""')}"`;
}

export function literal(texto: string): string {
  return `'${texto.replace(/'/g, "''")}'`;
}

/** Colunas da tabela no manifesto e o SQL do DuckDB que gera o Parquet a partir do NDJSON. */
export function planoParquet(
  colunas: string[],
  catalogo: Map<string, ColunaCatalogo> | undefined,
  entrada: string,
  saida: string,
  tudoTexto = false,
): { colunas: ColunaParquet[]; sql: string } {
  const convertidas = colunas.map((nome, i) => {
    const plano = tipoParquet(nome, tudoTexto ? undefined : catalogo?.get(nome), `c${i}`);
    if (tudoTexto) {
      const original = catalogo?.get(nome);
      const natural = original && (TEXTOS.has(original.base) || original.categoria === "e");
      plano.coluna = { ...plano.coluna, tipo: original?.tipo ?? "desconhecido", texto: !natural };
    }
    return plano;
  });
  const estrutura = colunas.map((_, i) => `c${i}: 'VARCHAR'`).join(", ");
  const selecao = convertidas
    .map((c, i) => `${c.expressao} AS ${identificador(colunas[i] ?? "")}`)
    .join(", ");
  const sql =
    `COPY (SELECT ${selecao} FROM read_json(${literal(entrada)}, format = 'newline_delimited', ` +
    `columns = {${estrutura}}, maximum_object_size = 1073741824)) ` +
    `TO ${literal(saida)} (FORMAT parquet, COMPRESSION zstd);`;
  return { colunas: convertidas.map((c) => c.coluna), sql };
}
