import { appContext, definePackage, viewContext } from 'nativescript-exact';

declare const __engineVariant: string;

const main = () => new android.os.Handler(android.os.Looper.getMainLooper());

// JS entered from a thread of Java's own, through a Runnable implemented here, then answered on the main thread.
const fromWorker = () => new Promise<string>((resolve) => {
  new java.lang.Thread(new java.lang.Runnable({
    run() {
      const thread = java.lang.Thread.currentThread().getName();
      let sum = 0;
      for (let i = 1; i <= 1000; i++) sum += i;
      main().post(new java.lang.Runnable({ run: () => resolve(`${thread} summed 1..1000 = ${sum}`) }));
    },
  })).start();
});

export default definePackage({
  names: {
    probe: async () => {
      const battery = appContext().getSystemService(android.content.Context.BATTERY_SERVICE) as android.os.BatteryManager;
      return {
        model: `${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}`,
        system: `Android ${android.os.Build.VERSION.RELEASE} (API ${android.os.Build.VERSION.SDK_INT})`,
        battery: battery.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY),
        heap: Math.round(java.lang.Runtime.getRuntime().maxMemory() / 1048576),
        engine: __engineVariant,
        worker: await fromWorker(),
      };
    },
  },

  views: {
    'ns-level': (props, events) => {
      const context = viewContext();
      // The activity's class is the app's, which the runtime's metadata does not describe: NativeScript reads it by
      // reflection the first time an instance reaches JS.
      console.log(`ns-level in ${context.getClass().getName()} of ${context.getPackageName()}`);
      const box = new android.widget.LinearLayout(context);
      box.setOrientation(android.widget.LinearLayout.VERTICAL);
      const label = new android.widget.TextView(context);
      const bar = new android.widget.SeekBar(context);
      bar.setMax(100);
      const show = (level: number) => label.setText(`android.widget.SeekBar, made in TypeScript: ${level}`);
      const apply = (next: Record<string, string>) => {
        const level = Number(next.level ?? 0);
        if (bar.getProgress() !== level) bar.setProgress(level);
        show(level);
      };
      bar.setOnSeekBarChangeListener(new android.widget.SeekBar.OnSeekBarChangeListener({
        onProgressChanged(_bar, level, fromUser) {
          show(level);
          if (fromUser) events.change(String(level));
        },
        onStartTrackingTouch() {},
        onStopTrackingTouch() {},
      }));
      box.addView(label);
      box.addView(bar);
      apply(props);
      events.intrinsicSize(280, 64);
      return { view: box, setProps: apply };
    },
  },
});
