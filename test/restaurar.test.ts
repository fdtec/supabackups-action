import { afterAll, describe, expect, it } from "bun:test";

import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ConexaoInvalida,
  lerChavePrivada,
  lerConexao,
  lerContagens,
  resumoDoErroPsql,
  scriptDeContagem,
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

  function ferramentas(contagem: string, falhaNoComando?: string) {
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
            await writeFile(join(pasta, nome), `-- ${nome}`);
          }
          await writeFile(join(pasta, "manifest.json"), manifesto);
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
        if (comando.includes("--single-transaction")) {
          return falhaNoComando
            ? { saida: "", erro: falhaNoComando, codigo: 3 }
            : { saida: "", erro: "", codigo: 0 };
        }
        return { saida: contagem, erro: "", codigo: 0 };
      },
    };
    return { f, comandos, mascarados, chave: () => chaveVista };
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
