/**
 * Teste automático de restauração (PRD, fase 2; recurso teste_restauracao do plano). Roda no
 * runner do cliente, quando o painel pede no job (uma vez por semana por projeto), depois do
 * envio do backup e com os .sql ainda em texto na pasta temporária, antes de apagá-los: não
 * precisa da chave privada, que continua só com o cliente.
 *
 * Os passos são os do restaurar-local.sh: um supabase/postgres da mesma versão principal em
 * container (só em 127.0.0.1), as migrations do Auth e do Storage, o comando padrão do PRD
 * (roles, schema, session_replication_role = replica, dados, numa transação só) e a contagem de
 * linhas de cada tabela comparada com o manifesto. O container e a rede são apagados no fim.
 *
 * Nada do banco vai para o log nem para o painel: só a situação, a imagem, quantas tabelas e as
 * divergências (nome da tabela e as duas contagens, como o manifesto já traz).
 */
import { join } from "node:path";

import {
  avaliarRestauracao,
  imagemParaVersao,
  type TabelaContada,
  type Validacao,
} from "./regras.ts";

const IMAGEM_AUTH = "supabase/gotrue:v2.200.0";
const IMAGEM_STORAGE = "supabase/storage-api:v1.112.46";
const PORTA = 54330;
/** Teto do teste inteiro; acima disso, para e informa falha (o backup já foi enviado). */
const LIMITE_MS = 25 * 60 * 1000;

type Rodar = (comando: string[], env?: Record<string, string>) => Promise<string>;

function senhaAleatoria(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function esperarPronto(rodar: Rodar, container: string): Promise<void> {
  // A imagem roda as migrations dela na primeira subida e reinicia o Postgres: espera estabilizar.
  let seguidos = 0;
  for (let tentativa = 0; tentativa < 90 && seguidos < 3; tentativa++) {
    await Bun.sleep(2000);
    try {
      await rodar(["docker", "exec", container, "pg_isready", "-U", "postgres", "-h", "localhost"]);
      seguidos += 1;
    } catch {
      seguidos = 0;
    }
  }
  if (seguidos < 3) throw new Error("o Postgres do container não ficou pronto");
}

async function executar(
  rodar: Rodar,
  pasta: string,
  tabelas: TabelaContada[],
  imagem: string,
  mascarar: (valor: string) => void,
): Promise<Validacao> {
  const inicio = Date.now();
  const sufixo = crypto.randomUUID().slice(0, 8);
  const container = `supabackups-teste-${sufixo}`;
  const rede = `supabackups-teste-${sufixo}`;
  const senha = senhaAleatoria();
  const jwt = senhaAleatoria();
  mascarar(senha);
  mascarar(jwt);
  try {
    await rodar(["docker", "network", "create", rede]);
    await rodar([
      "docker", "run", "-d", "--name", container, "--network", rede,
      "-p", `127.0.0.1:${PORTA}:5432`, "-e", `POSTGRES_PASSWORD=${senha}`,
      `supabase/postgres:${imagem}`,
    ]);
    await esperarPronto(rodar, container);
    const psqlNoContainer = (...args: string[]) =>
      rodar(
        ["docker", "exec", "-e", `PGPASSWORD=${senha}`, container,
          "psql", "-h", "localhost", "-U", "supabase_admin", "-d", "postgres",
          "-v", "ON_ERROR_STOP=1", "-q", ...args],
      );
    await psqlNoContainer(
      "-c", `alter role supabase_auth_admin password '${senha}'`,
      "-c", `alter role supabase_storage_admin password '${senha}'`,
    );
    const banco = `${container}:5432/postgres`;
    await rodar([
      "docker", "run", "--rm", "--network", rede,
      "-e", "GOTRUE_DB_DRIVER=postgres",
      "-e", `GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:${senha}@${banco}`,
      "-e", "GOTRUE_SITE_URL=http://localhost", "-e", "API_EXTERNAL_URL=http://localhost",
      "-e", `GOTRUE_JWT_SECRET=${jwt}`,
      IMAGEM_AUTH, "auth", "migrate",
    ]);
    await rodar([
      "docker", "run", "--rm", "--network", rede,
      "-e", `DATABASE_URL=postgres://supabase_storage_admin:${senha}@${banco}`,
      "-e", "DB_INSTALL_ROLES=false", "-e", "STORAGE_BACKEND=file",
      "-e", "FILE_STORAGE_BACKEND_PATH=/tmp", "-e", "TENANT_ID=stub", "-e", "REGION=local",
      "-e", "STORAGE_S3_REGION=local", "-e", "GLOBAL_S3_BUCKET=stub",
      "-e", `AUTH_JWT_SECRET=${jwt}`, "-e", "ANON_KEY=local", "-e", "SERVICE_KEY=local",
      "--entrypoint", "node", IMAGEM_STORAGE, "dist/scripts/migrate-call.js",
    ]);

    // Comando padrão do PRD, com o psql do runner (o mesmo do pg_dump). O destino é o
    // supabase_admin, como no restaurar-local.sh (tabelas de vector buckets do Storage).
    await rodar(
      [
        "psql", `postgresql://supabase_admin@127.0.0.1:${PORTA}/postgres`,
        "--single-transaction", "-v", "ON_ERROR_STOP=1", "-q",
        "-f", join(pasta, "roles.sql"), "-f", join(pasta, "schema.sql"),
        "-c", "SET session_replication_role = replica",
        "-f", join(pasta, "data.sql"),
      ],
      { PGPASSWORD: senha, PGSSLMODE: "disable" },
    );

    const restauradas = new Map<string, number | null>();
    for (const t of tabelas) {
      const nome = `"${t.schema.replaceAll('"', '""')}"."${t.tabela.replaceAll('"', '""')}"`;
      try {
        const saida = await psqlNoContainer("-At", "-c", `select count(*) from ${nome}`);
        restauradas.set(`${t.schema}.${t.tabela}`, Number(saida.trim()));
      } catch {
        restauradas.set(`${t.schema}.${t.tabela}`, null);
      }
    }
    return avaliarRestauracao(tabelas, restauradas, imagem, Date.now() - inicio);
  } finally {
    await rodar(["docker", "rm", "-f", container]).catch(() => "");
    await rodar(["docker", "network", "rm", rede]).catch(() => "");
  }
}

/**
 * Restaura o backup num container e compara com o manifesto. Nunca lança: o que der errado vira
 * { situacao: "falha", erro } (o backup já foi enviado e continua valendo).
 */
export async function testarRestauracao(
  rodar: Rodar,
  pasta: string,
  tabelas: TabelaContada[],
  versaoPostgres: string | null,
  limparErro: (mensagem: string) => string,
  mascarar: (valor: string) => void,
): Promise<Validacao> {
  const imagem = imagemParaVersao(versaoPostgres);
  if (!imagem) {
    return {
      situacao: "pulado",
      imagem: null,
      tabelas: tabelas.length,
      divergencias: [],
      erro: `Ainda não há imagem de teste para o Postgres ${versaoPostgres ?? "desconhecido"}.`,
      duracaoS: 0,
    };
  }
  const inicio = Date.now();
  let cronometro: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      executar(rodar, pasta, tabelas, imagem, mascarar),
      new Promise<never>((_, recusar) => {
        cronometro = setTimeout(
          () => recusar(new Error("o teste passou do limite de 25 minutos")),
          LIMITE_MS,
        );
      }),
    ]);
  } catch (erro) {
    return {
      situacao: "falha",
      imagem,
      tabelas: tabelas.length,
      divergencias: [],
      erro: limparErro(erro instanceof Error ? erro.message : String(erro)).slice(0, 500),
      duracaoS: Math.round((Date.now() - inicio) / 1000),
    };
  } finally {
    clearTimeout(cronometro);
  }
}
