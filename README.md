# Supabackups Action

Action central do [Supabackups](https://supabackups.com.br), da FDTEC. Ela roda no GitHub Actions do
**seu** repositório `supabackups-worker` (criado pelo template `fdtec/supabackups-worker`), nos seus
minutos, e faz o backup lógico dos seus projetos Supabase.

## O que ela faz

1. Pergunta ao painel, com o token da sua organização (`SUPABACKUPS_WORKER_TOKEN`), quais projetos copiar.
2. Para cada projeto, lê a connection string do secret `SUPABACKUPS_DB_<REF>` do seu repositório.
3. Faz o dump com a Supabase CLI e o `pg_dump` (roles, schema e dados), conta as linhas de cada
   tabela (`manifest.json`), compacta e criptografa com a **sua** chave pública `age`.
4. Converte cada tabela com linhas em Parquet, a partir do próprio `data.sql` (mesmo momento do
   dump, sem ler o banco de novo), com o DuckDB. Cada arquivo é criptografado separadamente com a
   mesma chave, para o Explorador de backup do painel abrir só a tabela pedida, no seu navegador.
   Tipos sem equivalente em Parquet (`interval`, arrays, geometria, `numeric` sem precisão...)
   saem como texto, marcados no manifesto. Se uma tabela não puder ser convertida, ela fica só no
   dump SQL, que continua sendo o arquivo de restauração.
5. Envia os arquivos criptografados pelos links assinados que o painel entrega e avisa o painel.
6. Uma vez por semana em cada projeto (nos planos com teste de restauração), restaura os arquivos
   SQL num banco Supabase descartável (contêiner `supabase/postgres` no próprio runner, ouvindo só
   em `127.0.0.1`), com o mesmo comando da restauração, e compara as linhas de cada tabela com o
   manifesto. O teste usa os arquivos antes da criptografia, então não precisa da chave privada;
   o painel recebe só o resultado (situação, tabelas e diferenças de contagem). O contêiner é
   apagado no fim, e uma versão do Postgres sem imagem de teste fica como "pulado".
7. Com a cópia do Storage ligada no painel (nos planos com backup do Storage), copia os arquivos
   dos buckets que ainda não estão guardados. A lista vem do próprio banco (`storage.objects`),
   e cada arquivo é lido pelo S3 do Storage com as chaves do secret `SUPABACKUPS_STORAGE_<REF>`
   (só leitura: a action nunca grava nem apaga no seu Storage), criptografado com a sua chave
   `age` e enviado com um nome opaco. Os nomes reais ficam só no `storage.json`, dentro do
   pacote criptografado. A falha do Storage não derruba o backup do banco.
8. Na restauração pelo GitHub (nos planos com esse recurso), disparada pelo painel com o backup e
   o projeto de destino: baixa o pacote pelo link assinado, abre com a chave privada, roda o
   comando padrão no destino e compara as linhas de cada tabela com o manifesto. A chave privada
   e a connection string do destino (Session Pooler, usuário `postgres`) chegam em dois secrets
   temporários (`SUPABACKUPS_RESTAURAR_<EXECUÇÃO>_CHAVE` e `_DESTINO`), gravados selados pelo
   seu navegador e apagados pelo painel no fim. A chave vai para um arquivo só do runner,
   apagado logo depois de abrir o pacote, e a pasta com os arquivos SQL é apagada no fim. O
   painel recebe só a situação e as contagens; um erro do `psql` vai só pela primeira linha.
   Por tabela, só as tabelas escolhidas voltam, num schema novo do destino
   (`restaurado_AAAAMMDD_HHMM`, pela data do backup): a action cria cada tabela com as colunas e
   os tipos do manifesto (em texto, se um tipo não existir no destino), copia só os blocos
   `COPY` delas do `data.sql` e confere as linhas, sem tocar nas tabelas atuais.
9. Na migração entre projetos (mesmo recurso do plano), disparada pelo painel com o projeto de
   destino: faz o dump da origem naquele momento, com o usuário de leitura (como no backup),
   aplica no destino com o mesmo comando padrão e compara as linhas de cada tabela da origem com
   as do destino. Não criptografa nem envia nada ao armazenamento, e não usa a chave privada: só a
   connection string do destino, no secret temporário `SUPABACKUPS_RESTAURAR_<EXECUÇÃO>_DESTINO`,
   apagado pelo painel no fim. Os arquivos SQL ficam só na pasta temporária, apagada no fim.

No teste de conexão, ela roda só duas consultas fixas de leitura (papel do usuário e tabelas com
permissão de escrita) e manda o resultado ao painel. Antes de cada backup, ela repete as duas consultas: se a conexão
deixou de ser somente leitura (por exemplo, trocada pelo usuário `postgres`), o painel reprova e o
backup não é feito até um novo teste aprovado.

## O que nunca sai do seu GitHub

- A connection string e a senha do banco: ficam nos secrets do seu repositório e são mascaradas no log.
- O conteúdo do banco: o painel recebe só os arquivos já criptografados, que só a sua chave privada
  abre, e o manifesto: nomes de tabelas e colunas, tipos, chaves primárias, contagens de linhas e tamanhos.

## Uso

O template já traz o workflow. Ele chama a action assim:

```yaml
- uses: fdtec/supabackups-action@v1
  with:
    segredos: ${{ toJSON(secrets) }}
    projeto-id: ${{ inputs.projeto_id }}
    execucao-id: ${{ inputs.execucao_id }}
```

`segredos` recebe todos os secrets do repositório, porque o nome de cada secret de projeto vem do
painel. A action usa só o `SUPABACKUPS_WORKER_TOKEN` e os `SUPABACKUPS_DB_<REF>` indicados.

| Input | Padrão | Para quê |
| --- | --- | --- |
| `segredos` | obrigatório | `${{ toJSON(secrets) }}` |
| `projeto-id` | vazio | Copiar só um projeto (vazio = rotina do dia) |
| `execucao-id` | vazio | Preenchido pelo painel no "Fazer backup agora", no "Testar conexão", na restauração e na migração |
| `painel-url` | URL do painel | Endereço das funções do painel |
| `postgres-versao` | `17` | Versão principal do `pg_dump` (igual ou mais nova que a dos seus projetos) |

## Restaurar um backup

O painel mostra os comandos no assistente de restauração (botão **Restaurar** em cada backup). O
comando padrão, igual para todos os destinos:

```bash
age -d -i supabackups-chave.txt <data-hora>.tar.gz.age | tar -xz

psql "<connection string de destino>" \
  --single-transaction -v ON_ERROR_STOP=1 \
  -f roles.sql -f schema.sql \
  -c 'SET session_replication_role = replica' \
  -f data.sql
```

Para restaurar num banco local e conferir as linhas de cada tabela com o `manifest.json`, use o
`restaurar-local.sh` (Linux ou WSL2 no Windows, com Docker, `age` e `jq`):

```bash
sudo apt-get install -y age jq          # e o Docker: curl -fsSL https://get.docker.com | sudo sh
curl -fsSLO https://raw.githubusercontent.com/fdtec/supabackups-action/v1/restaurar-local.sh
bash restaurar-local.sh <data-hora>.tar.gz.age supabackups-chave.txt --imagem <tag>
```

- `--imagem`: a tag da imagem `supabase/postgres` do projeto (ex.: `17.6.1.155`), em Project
  Settings > Infrastructure > Service versions, campo Postgres version.
- O script descriptografa numa pasta temporária, confere os checksums, sobe um container
  `supabase/postgres` só em `127.0.0.1` (porta 54329, troque com `PORTA_LOCAL`), atualiza os
  schemas `auth` e `storage`, roda o comando padrão e mostra `OK` ou `DIVERGÊNCIA` por tabela.
- No fim, apaga os arquivos descriptografados e o container (`--manter` deixa o container de pé).
- A chave privada fica só no seu computador: o script não envia nada a lugar nenhum.

## Versões

A tag `v1` aponta para a última versão estável. Para fixar uma versão exata, use o hash do commit
no lugar de `v1`. Mudanças que quebram o uso viram `v2`.

## Desenvolvimento

```sh
bun install
bun test       # regras puras e os fluxos com ferramentas de mentira (test/)
bun run check  # tipos
```
