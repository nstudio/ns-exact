import { definePackage } from 'nativescript-exact';

declare const __nsxThread: () => number;

export default definePackage({
  names: {
    echo: (args) => ({ echoed: args.text, jsThread: __nsxThread() }),
  },
});
