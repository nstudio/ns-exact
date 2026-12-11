package org.nativescript.exact;

import android.util.Log;

import com.tns.Logger;

/** The runtime's diagnostics. Verbose logging traces every marshalled call, so it is on only when asked for. */
final class LogcatLogger implements Logger {
    private boolean enabled;

    LogcatLogger(boolean enabled) {
        this.enabled = enabled;
    }

    @Override
    public boolean isEnabled() {
        return enabled;
    }

    @Override
    public void setEnabled(boolean isEnabled) {
        enabled = isEnabled;
    }

    @Override
    public void write(String msg) {
        write("TNS.Java", msg);
    }

    @Override
    public void write(String tag, String msg) {
        if (enabled) {
            Log.d(tag, msg);
        }
    }
}
