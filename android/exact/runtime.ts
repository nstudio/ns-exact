// `nativescript-exact` on Android: the same seam as Apple's (bridge/runtime.ts, bundled as is), and what only
// Android needs. scripts/nsx-android.mjs bundles this with each NativeScript package's android/native.ts.
export * from '../../bridge/runtime';

declare const __nsxHost: { viewContext(): android.content.Context | null; appContext(): android.content.Context };

/**
 * The Context a view factory makes its view with: the activity that will show it. Only while a factory runs;
 * keep the view's own getContext() for later.
 */
export function viewContext(): android.content.Context {
  const context = __nsxHost.viewContext();
  if (!context) throw new Error('viewContext() is only answered while a view factory runs');
  return context;
}

/** The application's Context, for services and anything that outlives a view. */
export function appContext(): android.content.Context {
  return __nsxHost.appContext();
}
