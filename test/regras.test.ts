import { describe, expect, it } from "bun:test";

import { readFileSync } from "node:fs";

import {
  ajustarScript,
  ConexaoInvalida,
  ContadorCopy,
  lerConexao,
  lerLinhasPsql,
  lerSegredos,
  limparErro,
  segredo,
  SEPARADOR_PSQL,
  separarIdentificador,
  versaoDoDump,
} from "../src/regras.ts";

const REF = "abcdefghijklmnopqrst";
const POOLER = "aws-0-sa-east-1.pooler.supabase.com";

describe("lerConexao", () => {
  it("aceita o Session Pooler com o usuário de leitura e normaliza a URL", () => {
    const conexao = lerConexao(
      `postgresql://supabackups_leitura.${REF}:a@b#c@${POOLER}:5432/postgres`,
      REF,
    );
    expect(conexao.senha).toBe("a@b#c");
    expect(conexao.url).toBe(
      `postgresql://supabackups_leitura.${REF}:a%40b%23c@${POOLER}:5432/postgres`,
    );
    expect(conexao.urlSemSenha).toBe(`postgresql://supabackups_leitura.${REF}@${POOLER}:5432/postgres`);
  });

  it("decodifica a senha já codificada", () => {
    const conexao = lerConexao(
      `postgresql://supabackups_leitura.${REF}:a%40b@${POOLER}:5432/postgres`,
      REF,
    );
    expect(conexao.senha).toBe("a@b");
  });

  it("recusa conexão direta, porta do transaction pooler, outro usuário e senha de exemplo", () => {
    const casos: [string, string][] = [
      [`postgresql://postgres:x@db.${REF}.supabase.co:5432/postgres`, "Session Pooler"],
      [`postgresql://supabackups_leitura.${REF}:x@${POOLER}:6543/postgres`, "porta 5432"],
      [`postgresql://postgres.${REF}:x@${POOLER}:5432/postgres`, `supabackups_leitura.${REF}`],
      [
        `postgresql://supabackups_leitura.outroprojetoaaaaaaaa:x@${POOLER}:5432/postgres`,
        `supabackups_leitura.${REF}`,
      ],
      [`postgresql://supabackups_leitura.${REF}:[YOUR-PASSWORD]@${POOLER}:5432/postgres`, "senha"],
      ["não é uma url", "formato"],
    ];
    for (const [texto, trecho] of casos) {
      expect(() => lerConexao(texto, REF)).toThrow(ConexaoInvalida);
      expect(() => lerConexao(texto, REF)).toThrow(trecho);
    }
  });

  it("não repete a senha na mensagem de erro", () => {
    try {
      lerConexao(`postgresql://postgres.${REF}:SenhaSecreta@${POOLER}:5432/postgres`, REF);
    } catch (erro) {
      expect((erro as Error).message).not.toContain("SenhaSecreta");
    }
  });
});

describe("secrets do repositório", () => {
  it("lê o JSON do toJSON(secrets) e devolve o secret pedido", () => {
    const segredos = lerSegredos(
      JSON.stringify({ SUPABACKUPS_DB_X: "valor", github_token: "ghs_x", numero: 1 }),
    );
    expect(segredos).toEqual({ SUPABACKUPS_DB_X: "valor", github_token: "ghs_x" });
    expect(segredo(segredos, "SUPABACKUPS_DB_X", "")).toBe("valor");
  });

  it("explica o que fazer quando falta o input ou o secret", () => {
    expect(() => lerSegredos(undefined)).toThrow("toJSON(secrets)");
    expect(() => lerSegredos("[1]")).toThrow("JSON");
    expect(() => segredo({}, "SUPABACKUPS_DB_Y", "Grave no painel.")).toThrow(
      "O secret SUPABACKUPS_DB_Y não está no repositório. Grave no painel.",
    );
  });
});

describe("ContadorCopy", () => {
  it("conta as linhas de cada bloco COPY, inclusive tabela vazia", () => {
    const contador = new ContadorCopy();
    const dump = [
      "SET session_replication_role = replica;",
      'COPY "auth"."users" ("id", "email") FROM stdin;',
      "1\ta@x.com",
      "2\tb@x.com",
      "\\.",
      "COPY public.vazia (id) FROM stdin;",
      "\\.",
      'COPY public."Pedidos" (id, nota) FROM stdin;',
      "10\tlinha com \\n quebra escapada",
      "\\.",
    ];
    for (const linha of dump) contador.linha(linha);
    expect(contador.resultado()).toEqual([
      { schema: "auth", tabela: "users", linhas: 2 },
      { schema: "public", tabela: "Pedidos", linhas: 1 },
      { schema: "public", tabela: "vazia", linhas: 0 },
    ]);
  });

  it("separa identificadores com aspas e pontos", () => {
    expect(separarIdentificador('"meu.schema"."a""b"')).toEqual({
      schema: "meu.schema",
      tabela: 'a"b',
    });
    expect(separarIdentificador("pedidos")).toEqual({ schema: "public", tabela: "pedidos" });
  });
});

describe("demais regras", () => {
  it("lê a versão do cabeçalho do pg_dump", () => {
    expect(
      versaoDoDump("--\n-- Dumped from database version 17.6\n-- Dumped by pg_dump version 17.6\n"),
    ).toBe("17.6");
    expect(versaoDoDump("sem cabeçalho")).toBeNull();
  });

  it("lê a saída do psql com o separador de controle", () => {
    const saida = ["leitura", "f", "17.6"].join(SEPARADOR_PSQL) + "\n";
    expect(lerLinhasPsql(saida, ["usuario", "rolsuper", "versao"])).toEqual([
      { usuario: "leitura", rolsuper: "f", versao: "17.6" },
    ]);
    expect(lerLinhasPsql("", ["tabela"])).toEqual([]);
    expect(lerLinhasPsql("public.a\npublic.b\n", ["tabela"])).toEqual([
      { tabela: "public.a" },
      { tabela: "public.b" },
    ]);
  });

  it("tira connection strings, links assinados e segredos das mensagens", () => {
    const erro =
      "falhou postgresql://u.ref:s3nh4@host:5432/postgres, de novo s3nh4 e " +
      "https://conta.r2.cloudflarestorage.com/b/x?X-Amz-Signature=abc";
    expect(limparErro(erro, ["s3nh4"])).toBe(
      "falhou postgresql://*** de novo *** e https://***",
    );
  });
});

describe("script da Supabase CLI 3.7.0", () => {
  for (const nome of ["roles", "schema", "data"]) {
    it(`tira o --role "postgres" e a senha do script de ${nome}`, () => {
      const original = readFileSync(new URL(`./cli-3.7.0/${nome}.sh`, import.meta.url), "utf8");
      const ajustado = ajustarScript(original);
      expect(ajustado).not.toContain('--role "postgres"');
      expect(ajustado).not.toContain("senha-falsa");
      expect(ajustado).toContain(nome === "roles" ? "pg_dumpall" : "pg_dump");
      expect(ajustado.split("\n").length).toBe(original.split("\n").length - 2);
    });
  }

  it("recusa script em formato desconhecido", () => {
    expect(() => ajustarScript("#!/bin/bash\npg_dump\n")).toThrow();
  });
});
