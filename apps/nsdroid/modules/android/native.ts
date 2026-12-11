// Nsdroid's own module: native.call, native.later and the <ns-swatch> view, in TypeScript on NativeScript.
// It names an androidx library class and one of Exact's host classes, which the SDK typings do not describe.
import { appContext, defineModule, viewContext } from 'nativescript-exact';

declare global {
  namespace androidx.core.content {
    class ContextCompat {
      static class: java.lang.Class<ContextCompat>;
      static checkSelfPermission(context: android.content.Context, permission: string): number;
      static getColor(context: android.content.Context, id: number): number;
    }
  }
  namespace dev.exact.canvas {
    class AssetRoot {
      static class: java.lang.Class<AssetRoot>;
      static INSTANCE: AssetRoot;
      of(context: android.content.Context): java.io.File;
    }
  }
}

const ContextCompat = androidx.core.content.ContextCompat;
const hex = (color: number) => `#${(color & 0xffffff).toString(16).padStart(6, '0')}`;

defineModule({
  call(request) {
    if (request.op !== 'facts') throw new Error(`no call ${request.op}`);
    const granted = ContextCompat.checkSelfPermission(appContext(), 'android.permission.POST_NOTIFICATIONS');
    return {
      compat: ContextCompat.class.getName(),
      notifications: granted === android.content.pm.PackageManager.PERMISSION_GRANTED ? 'granted' : 'not granted',
      exact: `${dev.exact.canvas.AssetRoot.class.getName()}: ${dev.exact.canvas.AssetRoot.INSTANCE.of(appContext()).getPath()}`,
    };
  },

  // Answers from a Java thread of its own: the reply crosses back to main, where the VM runs.
  later(request, reply) {
    if (request.op !== 'swatch') return reply.fail(`no later ${request.op}`);
    const main = new android.os.Handler(android.os.Looper.getMainLooper());
    new java.lang.Thread(new java.lang.Runnable({
      run() {
        const color = ContextCompat.getColor(appContext(), android.R.color.holo_purple);
        const thread = java.lang.Thread.currentThread().getName();
        main.post(new java.lang.Runnable({ run: () => reply.send({ color: hex(color), thread }) }));
      },
    })).start();
  },

  views: {
    'ns-swatch': (props) => {
      const context = viewContext();
      const label = new android.widget.TextView(context);
      label.setPadding(32, 24, 32, 24);
      label.setTextColor(android.graphics.Color.WHITE);
      label.setBackgroundColor(ContextCompat.getColor(context, android.R.color.holo_purple));
      const show = (p: Record<string, string>) => label.setText(`app module view · ${p.caption ?? ''}`);
      show(props);
      return { view: label, setProps: show };
    },
  },
});
