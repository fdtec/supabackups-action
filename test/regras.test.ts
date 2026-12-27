import { describe, expect, it } from "bun:test";

import { readFileSync } from "node:fs";

import {
  ajustarScript,
  avaliarRestauracao,
  imagemParaVersao,
  ConexaoInvalida,
  ContadorCopy,
  FiltroCopyVazio,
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

describe("FiltroCopyVazio", () => {
  function filtrar(linhas: string[]) {
    const filtro = new FiltroCopyVazio();
    const saida = [...linhas.flatMap((l) => filtro.linha(l)), ...filtro.fim()];
    return { saida, omitidos: filtro.omitidos };
  }

  it("tira só os blocos COPY sem linhas e mantém o resto na ordem", () => {
    const { saida, omitidos } = filtrar([
      "SET session_replication_role = replica;",
      'COPY "storage"."buckets_vectors" ("id", "type") FROM stdin;',
      "\\.",
      "",
      'COPY "public"."clientes" ("id", "nome") FROM stdin;',
      "1\tAna",
      "\\.",
      "",
      'COPY "storage"."vector_indexes" ("id") FROM stdin;',
      "\\.",
      "RESET ALL;",
    ]);
    expect(omitidos).toBe(2);
    expect(saida).toEqual([
      "SET session_replication_role = replica;",
      "",
      'COPY "public"."clientes" ("id", "nome") FROM stdin;',
      "1\tAna",
      "\\.",
      "",
      "RESET ALL;",
    ]);
  });

  it("não confunde uma linha de dado parecida com COPY dentro de um bloco", () => {
    const dump = [
      'COPY "public"."notas" ("texto") FROM stdin;',
      "primeira nota",
      'COPY "public"."x" FROM stdin;',
      "\\.",
    ];
    const { saida, omitidos } = filtrar(dump);
    expect(omitidos).toBe(0);
    expect(saida).toEqual(dump);
  });

  it("devolve um COPY pendente no fim do arquivo", () => {
    expect(filtrar(['COPY "public"."t" FROM stdin;']).saida).toEqual([
      'COPY "public"."t" FROM stdin;',
    ]);
  });
});

describe("teste de restauração", () => {
  it("escolhe a imagem pela versão principal e pula as que não conhece", () => {
    expect(imagemParaVersao("17.6")).toBe("17.6.1.155");
    expect(imagemParaVersao("15.8")).toBeNull();
    expect(imagemParaVersao(null)).toBeNull();
  });

  it("compara as linhas restauradas com as do manifesto", () => {
    const tabelas = [
      { schema: "public", tabela: "a", linhas: 3 },
      { schema: "public", tabela: "b", linhas: 0 },
      { schema: "auth", tabela: "users", linhas: 2 },
    ];
    const ok = avaliarRestauracao(
      tabelas,
      new Map([
        ["public.a", 3],
        ["public.b", 0],
        ["auth.users", 2],
      ]),
      "17.6.1.155",
      61_400,
    );
    expect(ok).toEqual({
      situacao: "ok",
      imagem: "17.6.1.155",
      tabelas: 3,
      divergencias: [],
      erro: null,
      duracaoS: 61,
    });
    const diverge = avaliarRestauracao(
      tabelas,
      new Map<string, number | null>([
        ["public.a", 2],
        ["public.b", 0],
        ["auth.users", null],
      ]),
      "17.6.1.155",
      1000,
    );
    expect(diverge.situacao).toBe("divergencia");
    expect(diverge.divergencias).toEqual([
      { tabela: "public.a", esperado: 3, restaurado: 2 },
      { tabela: "auth.users", esperado: 2, restaurado: null },
    ]);
  });

  it("guarda no máximo 20 divergências e avisa quantas havia", () => {
    const tabelas = Array.from({ length: 25 }, (_, i) => ({
      schema: "public",
      tabela: `t${i}`,
      linhas: 1,
    }));
    const r = avaliarRestauracao(tabelas, new Map(), "17.6.1.155", 0);
    expect(r.divergencias).toHaveLength(20);
    expect(r.erro).toContain("25 tabelas");
  });
});
