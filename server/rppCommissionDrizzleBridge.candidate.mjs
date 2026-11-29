// Nonproduction adapter: accepts ONLY the trusted active tx passed to the
// existing db.transaction(async tx => ...) callback. No transaction is started.
import { sql } from 'drizzle-orm';

export function commissionClientForDrizzleTransaction(tx) {
  if(!tx||typeof tx.execute!=='function') throw Error('INVALID_DRIZZLE_TRANSACTION');
  return Object.freeze({
    async query(text,params=[]) {
      if(typeof text!=='string'||!Array.isArray(params)) throw Error('INVALID_QUERY');
      // For the fixed internal enqueue queries only: placeholders outside string
      // literals, no dynamic SQL identifiers. Values remain bound parameters.
      const parts=[]; let position=0;
      for(const match of text.matchAll(/\$(\d+)/g)) {
        const index=Number(match[1])-1;
        if(index<0||index>=params.length) throw Error('INVALID_PARAMETER');
        parts.push(sql.raw(text.slice(position,match.index)),sql`${params[index]}`);
        position=match.index+match[0].length;
      }
      parts.push(sql.raw(text.slice(position)));
      return tx.execute(sql.join(parts,sql.raw('')));
    }
  });
}
