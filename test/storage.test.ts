import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assinarS3 } from "../src/s3.ts";
import {
  copiarStorage,
  idDoArquivo,
  lerArquivos,
  lerSegredoStorage,
  situacaoDaCopia,
} from "../src/storage.ts";

const REF = "abcdefghijklmnopqrst";
const SAL = "ab".repeat(32);

describe("assinatura S3", () => {
  it("confere com o exemplo da documentação da AWS (GET Object)", async () => {
    const r = await assinarS3(
      "examplebucket.s3.amazonaws.com",
      "us-east-1",
      "AKIAIOSFODNN7EXAMPLE",
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      {
        metodo: "GET",
        caminho: "/test.txt",
        cabecalhos: { range: "bytes=0-9" },
        hashDoCorpo: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      new Date("2013-05-24T00:00:00Z"),
    );
    expect(r.cabecalhos["Authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("secret do Storage", () => {
  const valido = {
    endpoint: `https://${REF}.storage.supabase.co/storage/v1/s3`,
    regiao: "sa-east-1",
    chaveId: "id",
    segredo: "segredo",
    sal: SAL,
  };
  it("lê o JSON do painel", () => {
    expect(lerSegredoStorage(JSON.stringify(valido), REF)).toEqual(valido);
  });
  it("recusa endpoint de outro projeto, região e sal inválidos", () => {
    const outro = { ...valido, endpoint: "https://outro.storage.supabase.co/storage/v1/s3" };
    expect(() => lerSegredoStorage(JSON.stringify(outro), REF)).toThrow("endpoint");
    expect(() => lerSegredoStorage(JSON.stringify({ ...valido, regiao: "x" }), REF)).toThrow();
    expect(() => lerSegredoStorage(JSON.stringify({ ...valido, sal: "12" }), REF)).toThrow();
    expect(() => lerSegredoStorage("{", REF)).toThrow("JSON");
  });
});

describe("arquivos e ids", () => {
  it("lê a saída do psql e gera ids opacos estáveis", async () => {
    const saida =
      '["fotos", "a b/c.png", "\\"e1\\"", 10, "image/png"]\n["docs", "x.pdf", "", 0, null]\n';
    const arquivos = lerArquivos(saida);
    expect(arquivos).toEqual([
      { bucket: "fotos", nome: "a b/c.png", etag: '"e1"', bytes: 10, mimetype: "image/png" },
      { bucket: "docs", nome: "x.pdf", etag: "", bytes: 0, mimetype: null },
    ]);
    const a = arquivos[0]!;
    const id = await idDoArquivo(SAL, a);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await idDoArquivo(SAL, a)).toBe(id);
    expect(await idDoArquivo(SAL, { ...a, etag: '"e2"' })).not.toBe(id);
    expect(await idDoArquivo("cd".repeat(32), a)).not.toBe(id);
  });
  it("situação da cópia", () => {
    expect(situacaoDaCopia(3, 0)).toBe("ok");
    expect(situacaoDaCopia(3, 1)).toBe("parcial");
    expect(situacaoDaCopia(3, 3)).toBe("falha");
  });
});

describe("copiarStorage", () => {
  let servidor: ReturnType<typeof Bun.serve>;
  let pasta: string;
  const recebidos = new Map<string, string>();
  const pedidosS3: string[] = [];

  beforeAll(async () => {
    pasta = await mkdtemp(join(tmpdir(), "storage-teste-"));
    servidor = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname.startsWith("/storage/v1/s3/")) {
          pedidosS3.push(decodeURIComponent(url.pathname));
          if (!req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) {
            return new Response("sem assinatura", { status: 403 });
          }
          if (url.pathname.endsWith("quebrado.txt")) return new Response("x", { status: 500 });
          return new Response(`conteudo de ${decodeURIComponent(url.pathname)}`);
        }
        if (req.method === "PUT" && url.pathname.startsWith("/r2/")) {
          recebidos.set(url.pathname.slice(4), await req.text());
          return new Response(null, { status: 200 });
        }
        return new Response("?", { status: 404 });
      },
    });
  });
  afterAll(async () => {
    servidor.stop(true);
    await rm(pasta, { recursive: true, force: true });
  });

  it("envia só o que falta, confirma e resume", async () => {
    const segredo = {
      endpoint: `http://localhost:${servidor.port}/storage/v1/s3`,
      regiao: "sa-east-1",
      chaveId: "id",
      segredo: "segredo",
      sal: SAL,
    };
    const linhas = [
      ["fotos", "ja-guardado.png", "e1", 5, "image/png"],
      ["fotos", "novo com espaço.png", "e2", 7, "image/png"],
      ["docs", "quebrado.txt", "e3", 1, "text/plain"],
    ];
    const ids = await Promise.all(
      linhas.map(([bucket, nome, etag, bytes]) =>
        idDoArquivo(SAL, {
          bucket: bucket as string,
          nome: nome as string,
          etag: etag as string,
          bytes: bytes as number,
          mimetype: null,
        }),
      ),
    );
    const pedidosPainel: Record<string, unknown>[] = [];
    const { resumo, itens } = await copiarStorage(segredo, {
      consultar: async () => linhas.map((l) => JSON.stringify(l)).join("\n"),
      painel: async <T>(corpo: object) => {
        const c = corpo as Record<string, unknown>;
        pedidosPainel.push(c);
        if (c["acao"] === "marcar") {
          // O primeiro já está guardado.
          const envios = (c["objetos"] as string[])
            .filter((id) => id !== ids[0])
            .map((id) => ({ id, url: `http://localhost:${servidor.port}/r2/${id}` }));
          return { envios } as T;
        }
        return { confirmados: c["objetos"] } as T;
      },
      criptografar: async (entrada, saida) => {
        await Bun.write(saida, `cifrado(${await Bun.file(entrada).text()})`);
      },
      pasta,
      log: () => {},
      erroLimpo: (e) => (e instanceof Error ? e.message : String(e)),
    });
    expect(resumo).toEqual({
      situacao: "parcial",
      buckets: 2,
      arquivos: 3,
      bytes: 13,
      novos: 1,
      falhas: 1,
      erro: "o Storage respondeu 500",
    });
    expect(recebidos.get(ids[1]!)).toBe(
      "cifrado(conteudo de /storage/v1/s3/fotos/novo com espaço.png)",
    );
    expect(pedidosS3).not.toContain("/storage/v1/s3/fotos/ja-guardado.png");
    expect(itens.map((i) => i.guardado)).toEqual([true, true, false]);
    expect(pedidosPainel.filter((p) => p["acao"] === "confirmar")).toEqual([
      { acao: "confirmar", objetos: [ids[1]] },
    ]);
  });
});
