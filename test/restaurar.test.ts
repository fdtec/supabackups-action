import { afterAll, describe, expect, it } from "bun:test";

import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  colunasDoManifesto,
  ConexaoInvalida,
  lerChavePrivada,
  lerConexao,
  lerContagens,
  nomesNoDestino,
  resumoDoErroPsql,
  scriptDaEstrutura,
  scriptDeContagem,
  SeletorDeTabelas,
  SEPARADOR_PSQL,
  tabelasDoManifesto,
} from "../src/regras.ts";
import { type Ferramentas, restaurarNoDestino } from "../src/restaurar.ts";

const REF = "abcdefghijklmnopqrst";
const DESTINO = "zyxwvutsrqponmlkjihg";
const POOLER = "aws-0-sa-east-1.pooler.supabase.com";
const CHAVE = `AGE-SECRET-KEY-1${"QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L".repeat(2).slice(0, 58)}`;

describe("regras da restauração pelo GitHub", () => {
  it("aceita o usuário postgres do destino e recusa o de leitura", () => {
    const conexao = lerConexao(`postgresql://postgres.${DESTINO}:s3nha@${POOLER}:5432/postgres`, DESTINO, "postgres");
    expect(conexao.urlSemSenha).toBe(`postgresql://postgres.${DESTINO}@${POOLER}:5432/postgres`);
    expect(() =>
      lerConexao(`postgresql://supabackups_leitura.${DESTINO}:x@${POOLER}:5432/postgres`, DESTINO, "postgres"),
    ).toThrow(`postgres.${DESTINO}`);
    // A connection string de outro projeto não serve: o destino é o que o painel confirmou.
    expect(() =>
      lerConexao(`postgresql://postgres.${REF}:x@${POOLER}:5432/postgres`, DESTINO, "postgres"),
    ).toThrow(ConexaoInvalida);
  });

  it("lê a chave privada com ou sem comentários e recusa o resto", () => {
    expect(lerChavePrivada(`# chave\n${CHAVE.toLowerCase()}\n`)).toBe(CHAVE);
    expect(() => lerChavePrivada("age1abc")).toThrow(ConexaoInvalida);
    expect(() => lerChavePrivada(`${CHAVE}\n${CHAVE}`)).toThrow(ConexaoInvalida);
    expect(() => lerChavePrivada(CHAVE.slice(0, -1))).toThrow(ConexaoInvalida);
  });

  it("tira as tabelas do manifesto e ignora as linhas sem contagem", () => {
    const json = JSON.stringify({
      tabelas: [
        { schema: "public", tabela: "a", linhas: 3, colunas: [] },
        { schema: "public", tabela: "b" },
        { schema: "auth", tabela: "users", linhas: 0 },
      ],
    });
    expect(tabelasDoManifesto(json)).toEqual([
      { schema: "public", tabela: "a", linhas: 3 },
      { schema: "auth", tabela: "users", linhas: 0 },
    ]);
    expect(() => tabelasDoManifesto("{")).toThrow("JSON");
    expect(() => tabelasDoManifesto("{}")).toThrow("tabelas");
  });

  it("monta a contagem com os nomes entre aspas e lê a saída pelo índice", () => {
    const tabelas = [
      { schema: "public", tabela: 'com "aspas"', linhas: 1 },
      { schema: "auth", tabela: "users", linhas: 2 },
      { schema: "public", tabela: "sumiu", linhas: 5 },
    ];
    expect(scriptDeContagem(tabelas)).toBe(
      'select 0, count(*) from "public"."com ""aspas""";\nselect 1, count(*) from "auth"."users";\nselect 2, count(*) from "public"."sumiu";',
    );
    const contagens = lerContagens(`0${SEPARADOR_PSQL}1\n1${SEPARADOR_PSQL}2\nlixo\n`, tabelas);
    expect([...contagens]).toEqual([
      ['public.com "aspas"', 1],
      ["auth.users", 2],
      ["public.sumiu", null],
    ]);
  });

  it("leva só a primeira linha ERROR do psql, sem a pasta temporária", () => {
    const saida = [
      'psql:/home/runner/work/_temp/supabackups-restaurar-x/schema.sql:42: ERROR:  schema "app" already exists',
      "DETAIL:  Key (id)=(segredo) already exists.",
    ].join("\n");
    expect(resumoDoErroPsql(saida)).toBe('schema.sql:42: ERROR:  schema "app" already exists');
    expect(resumoDoErroPsql("")).toBe("o psql parou sem mensagem de erro");
  });
});

describe("restaurarNoDestino", () => {
  const servidor = Bun.serve({
    port: 0,
    fetch: (pedido) =>
      new URL(pedido.url).pathname === "/pacote" ? new Response("cifrado") : new Response("", { status: 403 }),
  });
  afterAll(() => servidor.stop(true));

  const manifesto = JSON.stringify({
    tabelas: [
      { schema: "public", tabela: "a", linhas: 3 },
      { schema: "public", tabela: "b", linhas: 1 },
    ],
  });
  const segredos = {
    SUPABACKUPS_RESTAURAR_X_CHAVE: `# comentário\n${CHAVE}`,
    SUPABACKUPS_RESTAURAR_X_DESTINO: `postgresql://postgres.${DESTINO}:s3nha@${POOLER}:5432/postgres`,
  };

  function ferramentas(
    contagem: string,
    falhaNoComando?: string,
    pacote: { data?: string; manifesto?: string } = {},
  ) {
    const scripts: Record<string, string> = {};
    const comandos: string[][] = [];
    const mascarados: string[] = [];
    let chaveVista = "";
    const f: Ferramentas = {
      rodar: async (comando) => {
        comandos.push(comando);
        if (comando[0] === "age") {
          chaveVista = await readFile(comando[3] as string, "utf8");
          await writeFile(comando[5] as string, "pacote");
        }
        if (comando[0] === "tar") {
          const pasta = comando[4] as string;
          for (const nome of ["roles.sql", "schema.sql", "data.sql"]) {
            await writeFile(join(pasta, nome), nome === "data.sql" && pacote.data ? pacote.data : `-- ${nome}`);
          }
          await writeFile(join(pasta, "manifest.json"), pacote.manifesto ?? manifesto);
        }
        return "";
      },
      mascarar: (valor) => mascarados.push(valor),
      ambientePostgres: (conexao) => ({ PGPASSWORD: conexao.senha }),
      tirarCopyVazios: async () => 0,
      log: () => {},
      executar: async (comando, env) => {
        comandos.push(comando);
        expect(env["PGPASSWORD"]).toBe("s3nha");
        for (const [i, arg] of comando.entries()) {
          if (arg === "-f") {
            const caminho = comando[i + 1] as string;
            scripts[caminho.split(/[\\/]/).pop() as string] = await readFile(caminho, "utf8");
          }
        }
        if (comando.includes("--single-transaction")) {
          return falhaNoComando
            ? { saida: "", erro: falhaNoComando, codigo: 3 }
            : { saida: "", erro: "", codigo: 0 };
        }
        return { saida: contagem, erro: "", codigo: 0 };
      },
    };
    return { f, comandos, mascarados, scripts, chave: () => chaveVista };
  }

  const pedido = (caminho = "/pacote") => ({
    secretChave: "SUPABACKUPS_RESTAURAR_X_CHAVE",
    destinoRef: DESTINO,
    url: `http://localhost:${servidor.port}${caminho}`,
  });

  it("baixa, abre, restaura com o comando padrão e confere as linhas", async () => {
    const temp = await mkdtemp(join(tmpdir(), "sb-rest-"));
    const t = ferramentas(`0${SEPARADOR_PSQL}3\n1${SEPARADOR_PSQL}1\n`);
    const validacao = await restaurarNoDestino(segredos, "x", "SUPABACKUPS_RESTAURAR_X_DESTINO", pedido(), temp, t.f);
    expect(validacao).toMatchObject({ situacao: "ok", imagem: null, tabelas: 2, divergencias: [] });
    expect(t.chave()).toBe(`${CHAVE}\n`);
    expect(t.mascarados).toContain(CHAVE);
    expect(t.mascarados).toContain("s3nha");
    const padrao = t.comandos.find((c) => c.includes("--single-transaction")) ?? [];
    expect(padrao[1]).toBe(`postgresql://postgres.${DESTINO}@${POOLER}:5432/postgres`);
    const ordem = padrao.filter((p) => p.endsWith(".sql") || p.startsWith("SET"));
    expect(ordem.map((p) => p.split(/[\\/]/).pop())).toEqual([
      "roles.sql",
      "schema.sql",
      "SET session_replication_role = replica",
      "data.sql",
    ]);
    // A pasta temporária (com a chave e os .sql) não fica no runner.
    expect(await readdir(temp)).toEqual([]);
  });

  it("aponta as tabelas com contagem diferente", async () => {
    const temp = await mkdtemp(join(tmpdir(), "sb-rest-"));
    const t = ferramentas(`0${SEPARADOR_PSQL}2\n`);
    const validacao = await restaurarNoDestino(segredos, "x", "SUPABACKUPS_RESTAURAR_X_DESTINO", pedido(), temp, t.f);
    expect(validacao.situacao).toBe("divergencia");
    expect(validacao.divergencias).toEqual([
      { tabela: "public.a", esperado: 3, restaurado: 2 },
      { tabela: "public.b", esperado: 1, restaurado: null },
    ]);
  });

  it("para no erro do comando padrão sem levar o detalhe e apaga a pasta", async () => {
    const temp = await mkdtemp(join(tmpdir(), "sb-rest-"));
    const t = ferramentas("", "psql:/tmp/x/schema.sql:1: ERROR:  boom\nDETAIL:  valor secreto");
    const erro = await restaurarNoDestino(segredos, "x", "SUPABACKUPS_RESTAURAR_X_DESTINO", pedido(), temp, t.f).catch(
      (e: Error) => e.message,
    );
    expect(erro).toBe("O comando padrão parou no destino: schema.sql:1: ERROR:  boom");
    expect(existsSync(join(temp, "supabackups-restaurar-x"))).toBe(false);
  });

  it("recusa o link vencido e o secret que não está no repositório", async () => {
    const temp = await mkdtemp(join(tmpdir(), "sb-rest-"));
    const t = ferramentas("");
    await expect(
      restaurarNoDestino(segredos, "x", "SUPABACKUPS_RESTAURAR_X_DESTINO", pedido("/vencido"), temp, t.f),
    ).rejects.toThrow("HTTP 403");
    await expect(
      restaurarNoDestino({}, "x", "SUPABACKUPS_RESTAURAR_X_DESTINO", pedido(), temp, t.f),
    ).rejects.toThrow(ConexaoInvalida);
  });
});

describe("restauração por tabela", () => {
  it("dá nomes únicos no schema novo", () => {
    expect(
      nomesNoDestino([
        { schema: "public", tabela: "pedidos" },
        { schema: "public", tabela: "itens" },
        { schema: "app", tabela: "itens" },
      ]),
    ).toEqual(["pedidos", "public__itens", "app__itens"]);
  });

  it("separa só os COPY escolhidos, apontando para o schema novo", () => {
    const seletor = new SeletorDeTabelas(new Map([["public.a", "a"]]), "restaurado_20261227_0600");
    const saida = [
      "SET statement_timeout = 0;",
      'COPY "public"."a" ("id", "nome com ""aspas""") FROM stdin;',
      "1\tx",
      "\\.",
      'COPY "public"."b" ("id") FROM stdin;',
      "COPY falso dentro dos dados",
      "\\.",
    ].flatMap((l) => seletor.linha(l));
    expect(saida).toEqual([
      'COPY "restaurado_20261227_0600"."a" ("id", "nome com ""aspas""") FROM stdin;',
      "1\tx",
      "\\.",
    ]);
    expect(seletor.colunas.get("public.a")).toEqual(["id", 'nome com "aspas"']);
  });

  it("cria o schema e as tabelas com os tipos do backup, e em texto se o tipo faltar", () => {
    const script = scriptDaEstrutura(
      "restaurado_20261227_0600",
      [{ schema: "public", tabela: "a", colunas: [{ nome: "it's", tipo: "public.status" }] }],
      ["a"],
    );
    expect(script).toContain('create schema "restaurado_20261227_0600";');
    expect(script).toContain(
      `execute 'create table "restaurado_20261227_0600"."a" ("it''s" public.status)';`,
    );
    expect(script).toContain(`execute 'create table "restaurado_20261227_0600"."a" ("it''s" text)';`);
    expect(() => scriptDaEstrutura("public", [], [])).toThrow("schema");
  });

  it("lê as colunas do manifesto", () => {
    const colunas = colunasDoManifesto(
      JSON.stringify({ tabelas: [{ schema: "public", tabela: "a", colunas: [{ nome: "id", tipo: "bigint" }] }] }),
    );
    expect(colunas.get("public.a")).toEqual([{ nome: "id", tipo: "bigint" }]);
  });
});

describe("restaurarNoDestino por tabela", () => {
  const servidor = Bun.serve({ port: 0, fetch: () => new Response("cifrado") });
  afterAll(() => servidor.stop(true));

  it("aplica só a estrutura e os dados das tabelas escolhidas e confere as linhas", async () => {
    const temp = await mkdtemp(join(tmpdir(), "sb-tab-"));
    const data = [
      'COPY "public"."a" ("id") FROM stdin;',
      "1",
      "2",
      "\\.",
      'COPY "public"."b" ("id") FROM stdin;',
      "9",
      "\\.",
    ].join("\n");
    const manifesto = JSON.stringify({
      tabelas: [
        { schema: "public", tabela: "a", linhas: 2, colunas: [{ nome: "id", tipo: "bigint" }] },
        { schema: "public", tabela: "b", linhas: 1, colunas: [{ nome: "id", tipo: "bigint" }] },
      ],
    });
    const segredos = {
      CHAVE: CHAVE,
      DESTINO: `postgresql://postgres.${REF}:s3nha@${POOLER}:5432/postgres`,
    };
    const fakes = (() => {
      const scripts: Record<string, string> = {};
      const comandos: string[][] = [];
      const f: Ferramentas = {
        rodar: async (comando) => {
          if (comando[0] === "age") await writeFile(comando[5] as string, "pacote");
          if (comando[0] === "tar") {
            const pasta = comando[4] as string;
            await writeFile(join(pasta, "data.sql"), data);
            await writeFile(join(pasta, "manifest.json"), manifesto);
          }
          return "";
        },
        mascarar: () => {},
        ambientePostgres: () => ({}),
        tirarCopyVazios: async () => 0,
        log: () => {},
        executar: async (comando) => {
          comandos.push(comando);
          for (const [i, arg] of comando.entries()) {
            if (arg === "-f") {
              const caminho = comando[i + 1] as string;
              scripts[caminho.split(/[\\/]/).pop() as string] = await readFile(caminho, "utf8");
            }
          }
          if (comando.includes("--single-transaction")) return { saida: "", erro: "", codigo: 0 };
          return { saida: `0${SEPARADOR_PSQL}2\n`, erro: "", codigo: 0 };
        },
      };
      return { f, scripts, comandos };
    })();
    // O destino pode ser o próprio projeto do backup: só um schema novo é criado.
    const validacao = await restaurarNoDestino(
      segredos,
      "x",
      "DESTINO",
      {
        secretChave: "CHAVE",
        destinoRef: REF,
        url: `http://localhost:${servidor.port}/`,
        tabelas: ["public.a"],
        schema: "restaurado_20261227_0600",
      },
      temp,
      fakes.f,
    );
    expect(validacao).toMatchObject({ situacao: "ok", tabelas: 1, divergencias: [] });
    const padrao = fakes.comandos.find((c) => c.includes("--single-transaction")) ?? [];
    expect(padrao.filter((a) => a.endsWith(".sql")).map((a) => a.split(/[\\/]/).pop())).toEqual([
      "estrutura.sql",
      "tabelas.sql",
    ]);
    expect(padrao).not.toContain("SET session_replication_role = replica");
    expect(fakes.scripts["tabelas.sql"]).toBe(
      'COPY "restaurado_20261227_0600"."a" ("id") FROM stdin;\n1\n2\n\\.\n',
    );
    expect(fakes.scripts["contagem.sql"]).toBe(
      'select 0, count(*) from "restaurado_20261227_0600"."a";',
    );
    expect(await readdir(temp)).toEqual([]);
  });
});
