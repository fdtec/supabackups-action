# Supabackups Action

Action central do [Supabackups](https://supabackups.com.br), da FDTEC. Ela roda no GitHub Actions do
**seu** repositório `supabackups-worker` (criado pelo template `fdtec/supabackups-worker`), nos seus
minutos, e faz o backup lógico dos seus projetos Supabase.

## O que ela faz

1. Pergunta ao painel, com o token da sua organização (`SUPABACKUPS_WORKER_TOKEN`), quais projetos copiar.
2. Para cada projeto, lê a connection string do secret `SUPABACKUPS_DB_<REF>` do seu repositório.
3. Faz o dump com a Supabase CLI e o `pg_dump` (roles, schema e dados), conta as linhas de cada
   tabela (`manifest.json`), compacta e criptografa com a **sua** chave pública `age`.
4. Envia o arquivo criptografado pelo link assinado que o painel entrega e avisa o painel.

No teste de conexão, ela roda só duas consultas fixas de leitura (papel do usuário e tabelas com
permissão de escrita) e manda o resultado ao painel.

## O que nunca sai do seu GitHub

- A connection string e a senha do banco: ficam nos secrets do seu repositório e são mascaradas no log.
- O conteúdo do banco: o painel recebe só o arquivo já criptografado, que só a sua chave privada abre,
  e as contagens de linhas.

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
| `execucao-id` | vazio | Preenchido pelo painel no "Fazer backup agora" e no "Testar conexão" |
| `painel-url` | URL do painel | Endereço das funções do painel |
| `postgres-versao` | `17` | Versão principal do `pg_dump` (igual ou mais nova que a dos seus projetos) |

## Versões

A tag `v1` aponta para a última versão estável. Para fixar uma versão exata, use o hash do commit
no lugar de `v1`. Mudanças que quebram o uso viram `v2`.

## Desenvolvimento

```sh
bun install
bun test       # regras puras (test/regras.test.ts)
bun run check  # tipos
```
