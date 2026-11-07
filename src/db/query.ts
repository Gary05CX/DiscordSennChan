import type postgres from "postgres";

type Parameter = string | number | boolean | string[] | null;
class Fragment {
  constructor(readonly strings: TemplateStringsArray, readonly values: (Parameter | Fragment)[]) {}
}
export const fragment = (strings: TemplateStringsArray, ...values: (Parameter | Fragment)[]) =>
  new Fragment(strings, values);

export type Query = <Rows extends object[] = Record<string, unknown>[]>(
  strings: TemplateStringsArray, ...params: (Parameter | Fragment)[]
) => Promise<Rows>;

export interface Database {
  driver: "postgres" | "duckdb";
  query: Query;
  transaction<T>(run: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function queryWith(run: (text: string, values: Parameter[]) => Promise<object[]>): Query {
  return async <Rows extends object[]>(strings: TemplateStringsArray, ...values: (Parameter | Fragment)[]) => {
    const bindings: Parameter[] = [];
    const bind = (part: Fragment): string => part.values.reduce<string>((sql, value, index) =>
      sql + (value instanceof Fragment ? bind(value) : `$${bindings.push(value)}`) + part.strings[index + 1],
    part.strings[0]);
    return await run(bind(fragment(strings, ...values)), bindings) as Rows;
  };
}

export function postgresDatabase(sql: postgres.Sql): Database {
  const wrap = (sql: postgres.Sql | postgres.TransactionSql) => queryWith(async (text, values) =>
    await sql.unsafe(text, values));
  return {
    driver: "postgres",
    query: wrap(sql),
    async transaction<T>(run: (query: Query) => Promise<T>): Promise<T> {
      return await sql.begin((tx) => run(wrap(tx))) as T;
    },
    close: () => sql.end({ timeout: 5 }),
  };
}
