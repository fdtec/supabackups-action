/**
 * Leitura do Storage do projeto pelo protocolo S3 do Supabase, com as chaves S3 que o cliente
 * gravou no secret SUPABACKUPS_STORAGE_<REF> (AWS Signature V4 no cabeçalho, só WebCrypto).
 * Só GET: a action nunca grava nem apaga nada no Storage do cliente.
 */

const texto = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(chave: Uint8Array<ArrayBuffer> | ArrayBuffer, dados: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey(
    "raw",
    chave,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", k, texto.encode(dados));
}

/** Codificação da AWS: tudo menos A-Z a-z 0-9 - _ . ~ vira %XX. */
export function codificarAws(valor: string): string {
  return encodeURIComponent(valor).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface ChavesS3 {
  /** Endpoint S3 do Storage do projeto (https://<ref>.storage.supabase.co/storage/v1/s3). */
  endpoint: string;
  regiao: string;
  chaveId: string;
  segredo: string;
}

export interface PedidoS3 {
  metodo: "GET";
  /** Caminho sem codificar, já com a barra inicial (ex.: /storage/v1/s3/bucket/a b.png). */
  caminho: string;
  consulta?: Record<string, string>;
  /** Cabeçalhos extras assinados (minúsculos). */
  cabecalhos?: Record<string, string>;
  /** Hash do corpo; padrão UNSIGNED-PAYLOAD. */
  hashDoCorpo?: string;
}

/** Cabeçalhos assinados (Authorization, x-amz-date, x-amz-content-sha256) de um pedido. */
export async function assinarS3(
  host: string,
  regiao: string,
  chaveId: string,
  segredo: string,
  pedido: PedidoS3,
  agora: Date,
): Promise<{ consulta: string; caminho: string; cabecalhos: Record<string, string> }> {
  const carimbo = agora
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const dia = carimbo.slice(0, 8);
  const escopo = `${dia}/${regiao}/s3/aws4_request`;
  const hashDoCorpo = pedido.hashDoCorpo ?? "UNSIGNED-PAYLOAD";
  const cabecalhos: Record<string, string> = {
    host,
    "x-amz-content-sha256": hashDoCorpo,
    "x-amz-date": carimbo,
    ...pedido.cabecalhos,
  };
  const nomes = Object.keys(cabecalhos).sort();
  const consultaObj = pedido.consulta ?? {};
  const consulta = Object.keys(consultaObj)
    .sort()
    .map((nome) => `${codificarAws(nome)}=${codificarAws(consultaObj[nome] ?? "")}`)
    .join("&");
  const caminho = pedido.caminho.split("/").map(codificarAws).join("/");
  const canonico = [
    pedido.metodo,
    caminho,
    consulta,
    nomes.map((n) => `${n}:${String(cabecalhos[n]).trim()}\n`).join(""),
    nomes.join(";"),
    hashDoCorpo,
  ].join("\n");
  const paraAssinar = [
    "AWS4-HMAC-SHA256",
    carimbo,
    escopo,
    hex(await crypto.subtle.digest("SHA-256", texto.encode(canonico))),
  ].join("\n");
  let chave = await hmac(texto.encode(`AWS4${segredo}`), dia);
  for (const parte of [regiao, "s3", "aws4_request"]) chave = await hmac(chave, parte);
  const assinatura = hex(await hmac(chave, paraAssinar));
  const { host: _host, ...semHost } = cabecalhos;
  return {
    consulta,
    caminho,
    cabecalhos: {
      ...semHost,
      Authorization: `AWS4-HMAC-SHA256 Credential=${chaveId}/${escopo}, SignedHeaders=${nomes.join(";")}, Signature=${assinatura}`,
    },
  };
}

/** Faz um GET assinado no Storage do projeto. */
export async function getS3(
  chaves: ChavesS3,
  caminhoRelativo: string,
  consulta: Record<string, string> = {},
): Promise<Response> {
  const base = new URL(chaves.endpoint);
  const prefixo = base.pathname.replace(/\/+$/, "");
  const assinado = await assinarS3(
    base.host,
    chaves.regiao,
    chaves.chaveId,
    chaves.segredo,
    { metodo: "GET", caminho: `${prefixo}${caminhoRelativo}`, consulta },
    new Date(),
  );
  const url = `${base.protocol}//${base.host}${assinado.caminho}${assinado.consulta ? `?${assinado.consulta}` : ""}`;
  return fetch(url, { headers: assinado.cabecalhos });
}
