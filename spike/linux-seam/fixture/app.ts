import { name } from '@ns-exact/linux-seam';
import type { Answer, Sources } from './app.contract.d.ts';

void name;

export const grants = '';

// Whether any press has reached the module: until then `counter` leaves it unstarted.
let started = false;

const sources: Sources = {
  ns: async ([op, ms], _store, _storage, native) => {
    try {
      if (!native?.available) return { text: 'no native module' };
      started = true;
      const request = { op, ms: Number(ms) };
      const answer = ['work', 'bump', 'tick'].includes(op) ? await native.later(request) : native.call(request);
      return { text: JSON.stringify(answer) };
    } catch (e: any) {
      return { text: `refused: ${e.message}` };
    }
  },
  counter: async (_args, _store, _storage, native) => {
    if (!native?.available) return { text: 'no native module' };
    native.watch('ns');
    if (!started) return { text: 'not started' };
    return { text: `count ${native.call({ op: 'count' }).count}` };
  },
};

export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);
