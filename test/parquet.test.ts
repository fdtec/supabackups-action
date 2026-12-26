import { describe, expect, it } from "bun:test";

import {
  agruparCatalogo,
  agruparChaves,
  campoCopy,
  chaveTabela,
  type ColunaCatalogo,
  lerCabecalhoCopy,
  linhaCopyParaJson,
  planoParquet,
  tipoParquet,
} from "../src/parquet.ts";

function coluna(base: string, extra: Partial<ColunaCatalogo> = {}): ColunaCatalogo {
  return { nome: "x", tipo: base, base, categoria: "b", formatoBase: base, ...extra };
}

describe("lerCabecalhoCopy", () => {
  it("lê o formato da Supabase CLI (tudo entre aspas)", () => {
    expect(lerCabecalhoCopy('COPY "auth"."users" ("instance_id", "id") FROM stdin;')).toEqual({
      schema: "auth",
      tabela: "users",
      colunas: ["instance_id", "id"],
    });
  });

  it("lê nomes sem aspas e nomes com aspas, espaços, pontos e parênteses", () => {
    expect(lerCabecalhoCopy("COPY public.pedidos (id, valor) FROM stdin;")).toEqual({
      schema: "public",
      tabela: "pedidos",
      colunas: ["id", "valor"],
    });
    expect(
      lerCabecalhoCopy('COPY "Vendas"."itens (2026).x" ("a ""b""", "c, d") FROM stdin;'),
    ).toEqual({ schema: "Vendas", tabela: "itens (2026).x", colunas: ['a "b"', "c, d"] });
  });

  it("recusa o que não é cabeçalho de COPY", () => {
    expect(lerCabecalhoCopy("SET session_replication_role = replica;")).toBeNull();
    expect(lerCabecalhoCopy("COPY pedidos (id) FROM stdin;")).toBeNull();
    expect(lerCabecalhoCopy('COPY "a"."b" ("c" FROM stdin;')).toBeNull();
  });
});

describe("campoCopy e linhaCopyParaJson", () => {
  it("desfaz os escapes do formato texto do COPY", () => {
    expect(campoCopy("\\N")).toBeNull();
    expect(campoCopy("simples")).toBe("simples");
    expect(campoCopy("a\\tb\\nc\\\\d")).toBe("a\tb\nc\\d");
    expect(campoCopy("\\\\N")).toBe("\\N");
    expect(campoCopy("\\101\\x42")).toBe("AB");
    expect(campoCopy("\\x0102")).toBe("\u0001" + "02");
  });

  it("monta o objeto com c0, c1... e confere o número de campos", () => {
    expect(linhaCopyParaJson("1\t\\N\tJoão \\\\ \"x\"", 3)).toBe(
      '{"c0":"1","c1":null,"c2":"João \\\\ \\"x\\""}',
    );
    expect(() => linhaCopyParaJson("1\t2", 3)).toThrow("2 campos");
  });
});

describe("tipoParquet", () => {
  it("converte os tipos com equivalente e marca o resto como texto", () => {
    expect(tipoParquet("a", coluna("int8"), "c0")).toEqual({
      coluna: { nome: "a", tipo: "int8", tipoParquet: "BIGINT", texto: false },
      expressao: "CAST(c0 AS BIGINT)",
    });
    expect(tipoParquet("a", coluna("bytea"), "c1").expressao).toBe("from_hex(substr(c1, 3))");
    expect(tipoParquet("a", coluna("jsonb"), "c0").coluna.tipoParquet).toBe("JSON");
    expect(tipoParquet("a", coluna("interval"), "c0").coluna).toMatchObject({
      tipoParquet: "VARCHAR",
      texto: true,
    });
    expect(tipoParquet("a", coluna("geometry"), "c0").coluna.texto).toBe(true);
    expect(tipoParquet("a", coluna("_int4"), "c0").coluna.texto).toBe(true);
    // O Parquet perderia o fuso escrito do timetz.
    expect(tipoParquet("a", coluna("timetz"), "c0")).toEqual({
      coluna: { nome: "a", tipo: "timetz", tipoParquet: "VARCHAR", texto: true },
      expressao: "c0",
    });
    expect(tipoParquet("a", coluna("time"), "c0").coluna.tipoParquet).toBe("TIME");
  });

  it("textos e enums viram VARCHAR sem a marca de texto", () => {
    expect(tipoParquet("a", coluna("varchar"), "c0").coluna.texto).toBe(false);
    expect(tipoParquet("a", coluna("status", { categoria: "e" }), "c0").coluna).toMatchObject({
      tipoParquet: "VARCHAR",
      texto: false,
    });
  });

  it("numeric com precisão vira DECIMAL; sem precisão, texto", () => {
    expect(
      tipoParquet("a", coluna("numeric", { formatoBase: "numeric(12,2)" }), "c0").coluna
        .tipoParquet,
    ).toBe("DECIMAL(12,2)");
    expect(tipoParquet("a", coluna("numeric"), "c0").coluna.texto).toBe(true);
    expect(
      tipoParquet("a", coluna("numeric", { formatoBase: "numeric(60,2)" }), "c0").coluna.texto,
    ).toBe(true);
  });

  it("domínio usa o tipo base e guarda o nome declarado", () => {
    const dominio = coluna("int4", { tipo: "minha_idade" });
    expect(tipoParquet("idade", dominio, "c0").coluna).toEqual({
      nome: "idade",
      tipo: "minha_idade",
      tipoParquet: "INTEGER",
      texto: false,
    });
  });

  it("coluna fora do catálogo fica texto", () => {
    expect(tipoParquet("a", undefined, "c0").coluna).toMatchObject({
      tipo: "desconhecido",
      texto: true,
    });
  });
});

describe("planoParquet", () => {
  const catalogo = agruparCatalogo([
    {
      schema: "public",
      tabela: "t",
      nome: "id",
      tipo: "bigint",
      base: "int8",
      categoria: "b",
      formatoBase: "bigint",
    },
    {
      schema: "public",
      tabela: "t",
      nome: 'nome "x"',
      tipo: "text",
      base: "text",
      categoria: "b",
      formatoBase: "text",
    },
  ]).get(chaveTabela("public", "t"));

  it("gera o SQL do DuckDB com os nomes e caminhos escapados", () => {
    const plano = planoParquet(["id", 'nome "x"'], catalogo, "/tmp/a'b.ndjson", "/tmp/s.parquet");
    expect(plano.sql).toBe(
      `COPY (SELECT CAST(c0 AS BIGINT) AS "id", c1 AS "nome ""x""" FROM read_json('/tmp/a''b.ndjson', ` +
        `format = 'newline_delimited', columns = {c0: 'VARCHAR', c1: 'VARCHAR'}, ` +
        `maximum_object_size = 1073741824)) TO '/tmp/s.parquet' (FORMAT parquet, COMPRESSION zstd);`,
    );
    expect(plano.colunas.map((c) => c.tipoParquet)).toEqual(["BIGINT", "VARCHAR"]);
  });

  it("no plano B (tudo texto) só marca as colunas que não eram texto", () => {
    const plano = planoParquet(["id", 'nome "x"'], catalogo, "e", "s", true);
    expect(plano.colunas).toEqual([
      { nome: "id", tipo: "bigint", tipoParquet: "VARCHAR", texto: true },
      { nome: 'nome "x"', tipo: "text", tipoParquet: "VARCHAR", texto: false },
    ]);
    expect(plano.sql).toContain("SELECT c0 AS");
  });
});

describe("agruparChaves", () => {
  it("agrupa as colunas da chave primária por tabela, na ordem da consulta", () => {
    const chaves = agruparChaves([
      { schema: "public", tabela: "itens", nome: "pedido_id" },
      { schema: "public", tabela: "itens", nome: "linha" },
      { schema: "auth", tabela: "users", nome: "id" },
    ]);
    expect(chaves.get(chaveTabela("public", "itens"))).toEqual(["pedido_id", "linha"]);
    expect(chaves.get(chaveTabela("auth", "users"))).toEqual(["id"]);
    expect(chaves.get(chaveTabela("public", "sem_chave"))).toBeUndefined();
  });
});
