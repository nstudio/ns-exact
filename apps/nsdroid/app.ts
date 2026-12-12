import type { Answer, Result, Sources } from './app.contract.d.ts';

export const grants = '';

// The app module's answers, asked for only once the button has started NativeScript. Each watches `nsx:reload`,
// which the module raises when development bytecode replaces its code, so the screen shows what the new code answers.
const sources: Sources = {
  appFacts: ([started], _store, _storage, native) => {
    if (started !== 'yes' || !native?.available) return { compat: '', notifications: '', exact: '' };
    native.watch('nsx:reload');
    return native.call({ op: 'facts' }) as Result<'appFacts'>;
  },
  appSwatch: async ([started], _store, _storage, native) => {
    if (started !== 'yes' || !native?.available) return { color: '', thread: '' };
    native.watch('nsx:reload');
    return (await native.later({ op: 'swatch' })) as Result<'appSwatch'>;
  },
};

export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);
