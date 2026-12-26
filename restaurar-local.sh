#!/usr/bin/env bash
# Restaura um backup do Supabackups num Postgres local e confere as linhas de cada tabela.
#
# Uso:
#   bash restaurar-local.sh <arquivo.tar.gz.age> <chave-privada.txt> [--imagem <tag>] [--manter]
#
#   --imagem <tag>  tag da imagem supabase/postgres (ex.: 17.6.1.155). Obrigatória quando o
#                   manifest.json não traz a tag; fica em Project Settings > Infrastructure,
#                   seção Service versions, campo Postgres version.
#   --manter        não apaga o container no fim (para inspecionar os dados).
#
# Precisa de: age, docker e jq. A restauração é o comando padrão do PRD (seção Restauração), com a
# connection string do container: roda com o psql do computador, se for da versão 17 ou mais nova,
# ou com o psql da própria imagem supabase/postgres (mesma linha de comando, rede do host).
# Os dados descriptografados ficam numa pasta temporária, apagada no fim, aconteça o que acontecer.
# O banco do container só escuta em 127.0.0.1 (porta PORTA_LOCAL, padrão 54329).
# Saída: 0 se todas as tabelas conferem, 1 se houver divergência ou erro.
#
# O dump não leva a estrutura dos schemas auth e storage (são da Supabase), só os dados. A imagem
# supabase/postgres traz esses schemas numa versão antiga; na Supabase quem os atualiza são os
# serviços de Auth e Storage. Por isso o script roda as migrations desses dois serviços antes de
# restaurar, como a Supabase CLI faz localmente. Versões nas variáveis abaixo (podem ser trocadas
# pelo ambiente): use versões iguais ou mais novas que as do projeto.

set -euo pipefail

CONTAINER="supabackups-restauracao"
REDE="supabackups-restauracao"
SENHA="teste-local"
IMAGEM_AUTH="${IMAGEM_AUTH:-supabase/gotrue:v2.200.0}"
IMAGEM_STORAGE="${IMAGEM_STORAGE:-supabase/storage-api:v1.112.46}"
JWT_LOCAL="segredo-local-so-para-as-migrations-0000"
PORTA="${PORTA_LOCAL:-54329}"

erro() { echo "Erro: $*" >&2; exit 1; }

[ $# -ge 2 ] || erro "uso: $0 <arquivo.tar.gz.age> <chave-privada.txt> [--imagem <tag>] [--manter]"
ARQUIVO="$1"
CHAVE="$2"
shift 2
IMAGEM=""
MANTER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --imagem) IMAGEM="${2:-}"; shift 2 ;;
    --manter) MANTER=1; shift ;;
    *) erro "opção desconhecida: $1" ;;
  esac
done

[ -f "$ARQUIVO" ] || erro "arquivo não encontrado: $ARQUIVO"
[ -f "$CHAVE" ] || erro "chave privada não encontrada: $CHAVE"
for programa in age docker jq; do
  command -v "$programa" >/dev/null || erro "instale o $programa (veja https://github.com/fdtec/supabackups-action#restaurar-um-backup)"
done
docker info >/dev/null 2>&1 || erro "o Docker não está rodando (ou falta permissão: grupo docker)"

PASTA="$(mktemp -d)"
limpar() {
  rm -rf "$PASTA"
  if [ "$MANTER" -eq 0 ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker network rm "$REDE" >/dev/null 2>&1 || true
  fi
}
trap limpar EXIT

echo "1/6 Descriptografando e extraindo..."
age -d -i "$CHAVE" "$ARQUIVO" 2>/dev/null | tar -xz -C "$PASTA" \
  || erro "não foi possível abrir o arquivo (chave privada errada ou arquivo corrompido)"
for parte in manifest.json roles.sql schema.sql data.sql; do
  [ -f "$PASTA/$parte" ] || erro "o backup não tem $parte"
done

echo "2/6 Conferindo os checksums do manifesto..."
for parte in roles.sql schema.sql data.sql; do
  esperado="$(jq -r --arg p "$parte" '.arquivos[$p].sha256 // empty' "$PASTA/manifest.json")"
  [ -n "$esperado" ] || erro "o manifesto não tem o checksum de $parte"
  obtido="$(sha256sum "$PASTA/$parte" | cut -d' ' -f1)"
  [ "$esperado" = "$obtido" ] || erro "checksum de $parte não confere"
  echo "    $parte OK"
done

if [ -z "$IMAGEM" ]; then
  IMAGEM="$(jq -r '.imagemPostgres // empty' "$PASTA/manifest.json")"
fi
[ -n "$IMAGEM" ] || erro "o manifesto não traz a tag da imagem. Passe --imagem <tag>, com a versão \
que aparece em Project Settings > Infrastructure > Service versions (Postgres $(jq -r '.versaoPostgres // "?"' "$PASTA/manifest.json"))."

echo "3/6 Subindo supabase/postgres:$IMAGEM..."
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker network rm "$REDE" >/dev/null 2>&1 || true
docker network create "$REDE" >/dev/null
docker run -d --name "$CONTAINER" --network "$REDE" -p "127.0.0.1:$PORTA:5432" \
  -e POSTGRES_PASSWORD="$SENHA" "supabase/postgres:$IMAGEM" >/dev/null \
  || erro "não foi possível subir o container (a porta $PORTA está livre? troque com PORTA_LOCAL)"
# A imagem roda as migrations dela na primeira subida e reinicia o Postgres: espera estabilizar.
pronto=0
for _ in $(seq 1 90); do
  if docker exec "$CONTAINER" pg_isready -U postgres -h localhost >/dev/null 2>&1; then
    pronto=$((pronto + 1))
    [ "$pronto" -ge 3 ] && break
  else
    pronto=0
  fi
  sleep 2
done
[ "$pronto" -ge 3 ] || erro "o Postgres do container não ficou pronto (docker logs $CONTAINER)"

psql_local() {
  docker exec -i -e PGPASSWORD="$SENHA" "$CONTAINER" \
    psql -h localhost -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q "$@"
}

echo "4/6 Atualizando os schemas auth e storage ($IMAGEM_AUTH, $IMAGEM_STORAGE)..."
# Na imagem, esses papéis não têm senha; os serviços entram com eles para rodar as migrations.
# O postgres também, para a connection string de destino do comando padrão.
psql_local -c "alter role supabase_auth_admin password '$SENHA'" \
  -c "alter role supabase_storage_admin password '$SENHA'" \
  -c "alter role postgres password '$SENHA'"
URL_DB="$CONTAINER:5432/postgres"
docker run --rm --network "$REDE" \
  -e GOTRUE_DB_DRIVER=postgres \
  -e GOTRUE_DB_DATABASE_URL="postgres://supabase_auth_admin:$SENHA@$URL_DB" \
  -e GOTRUE_SITE_URL=http://localhost -e API_EXTERNAL_URL=http://localhost \
  -e GOTRUE_JWT_SECRET="$JWT_LOCAL" \
  "$IMAGEM_AUTH" auth migrate >"$PASTA/auth.log" 2>&1 \
  || { tail -5 "$PASTA/auth.log" >&2; erro "as migrations do Auth falharam"; }
docker run --rm --network "$REDE" \
  -e DATABASE_URL="postgres://supabase_storage_admin:$SENHA@$URL_DB" \
  -e DB_INSTALL_ROLES=false -e STORAGE_BACKEND=file -e FILE_STORAGE_BACKEND_PATH=/tmp \
  -e TENANT_ID=stub -e REGION=local -e STORAGE_S3_REGION=local -e GLOBAL_S3_BUCKET=stub \
  -e AUTH_JWT_SECRET="$JWT_LOCAL" -e ANON_KEY=local -e SERVICE_KEY=local \
  --entrypoint node "$IMAGEM_STORAGE" dist/scripts/migrate-call.js >"$PASTA/storage.log" 2>&1 \
  || { tail -5 "$PASTA/storage.log" >&2; erro "as migrations do Storage falharam"; }

echo "5/6 Restaurando com o comando padrão..."
# No container local, o destino é o supabase_admin (superusuário da imagem): as tabelas dos vector
# buckets do Storage (storage.buckets_vectors, storage.vector_indexes) não aceitam escrita do postgres,
# e backups antigos trazem um COPY delas mesmo vazias. O container só existe nesta máquina.
DESTINO="postgresql://supabase_admin:$SENHA@localhost:$PORTA/postgres"
# psql do computador (17 ou mais novo, como o pg_dump do backup) ou o da imagem, com a pasta
# do backup montada: a linha de comando é a mesma nos dois casos.
versao_psql="$(psql --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
if [ -n "$versao_psql" ] && [ "$versao_psql" -ge 17 ]; then
  rodar_psql() { (cd "$PASTA" && psql "$@"); }
  echo "    psql $versao_psql do computador"
else
  rodar_psql() {
    docker run --rm --network host -v "$PASTA:/backup" -w /backup --entrypoint psql \
      "supabase/postgres:$IMAGEM" "$@"
  }
  echo "    psql da imagem supabase/postgres:$IMAGEM"
fi
echo "    psql \"postgresql://supabase_admin:***@localhost:$PORTA/postgres\" \\"
echo "      --single-transaction -v ON_ERROR_STOP=1 \\"
echo "      -f roles.sql -f schema.sql \\"
echo "      -c 'SET session_replication_role = replica' \\"
echo "      -f data.sql"
rodar_psql "$DESTINO" \
  --single-transaction -v ON_ERROR_STOP=1 \
  -f roles.sql -f schema.sql \
  -c 'SET session_replication_role = replica' \
  -f data.sql >"$PASTA/restauracao.log" 2>&1 \
  || { grep -m 3 -E "ERRO|ERROR|FATAL" "$PASTA/restauracao.log" >&2 || tail -3 "$PASTA/restauracao.log" >&2; erro "a restauração falhou; nada foi gravado (transação única)"; }

echo "6/6 Comparando as linhas de cada tabela com o manifesto..."
total=0
divergentes=0
while IFS=$'\t' read -r schema tabela esperado; do
  total=$((total + 1))
  consulta="select count(*) from \"${schema//\"/\"\"}\".\"${tabela//\"/\"\"}\""
  # </dev/null: o docker exec -i leria a lista de tabelas que alimenta este laço.
  obtido="$(psql_local -At -c "$consulta" </dev/null 2>/dev/null || echo "erro")"
  if [ "$obtido" = "$esperado" ]; then
    printf '  OK          %s.%s (%s)\n' "$schema" "$tabela" "$esperado"
  else
    divergentes=$((divergentes + 1))
    printf '  DIVERGÊNCIA %s.%s: manifesto %s, restaurado %s\n' "$schema" "$tabela" "$esperado" "$obtido"
  fi
done < <(jq -r '.tabelas[] | [.schema, .tabela, (.linhas | tostring)] | @tsv' "$PASTA/manifest.json")

echo
if [ "$divergentes" -eq 0 ]; then
  echo "Resultado: $total tabela(s), todas OK."
else
  echo "Resultado: $divergentes de $total tabela(s) com divergência."
fi
if [ "$MANTER" -eq 1 ]; then
  echo "Container mantido: psql \"postgresql://postgres:$SENHA@localhost:$PORTA/postgres\""
  echo "  (ou docker exec -it $CONTAINER psql -U postgres)"
  echo "Para apagar: docker rm -f $CONTAINER && docker network rm $REDE"
fi
[ "$divergentes" -eq 0 ]
