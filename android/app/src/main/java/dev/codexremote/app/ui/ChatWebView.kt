package dev.codexremote.app.ui

import android.content.Context
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.webkit.WebView

internal class ChatWebView(context: Context) : WebView(context) {
    @Volatile var softEnter = false

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(outAttrs) ?: return null
        if (!softEnter || outAttrs.inputType and InputType.TYPE_TEXT_FLAG_MULTI_LINE == 0) return connection
        outAttrs.imeOptions = outAttrs.imeOptions or EditorInfo.IME_FLAG_NO_ENTER_ACTION
        return NewlineConnection(connection) { softEnter }
    }
}

/** Only the IME path: hardware shortcuts and composing text stay with Chromium. */
internal class NewlineConnection(target: InputConnection, private val enabled: () -> Boolean) :
    InputConnectionWrapper(target, false) {
    override fun sendKeyEvent(event: KeyEvent): Boolean {
        if (!enabled() || event.keyCode != KeyEvent.KEYCODE_ENTER || !event.hasNoModifiers()) {
            return super.sendKeyEvent(event)
        }
        return super.sendKeyEvent(KeyEvent(event.downTime, event.eventTime, event.action, event.keyCode,
            event.repeatCount, event.metaState or KeyEvent.META_SHIFT_ON, event.deviceId, event.scanCode,
            event.flags, event.source))
    }

    override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
        if (!enabled() || text?.length != 1 || text[0] != '\n') return super.commitText(text, newCursorPosition)
        return newline()
    }

    override fun performEditorAction(editorAction: Int): Boolean {
        if (!enabled() || editorAction != EditorInfo.IME_ACTION_SEND) return super.performEditorAction(editorAction)
        return newline()
    }

    private fun newline(): Boolean {
        val now = SystemClock.uptimeMillis()
        val down = KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER, 0, KeyEvent.META_SHIFT_ON)
        val accepted = super.sendKeyEvent(down)
        return super.sendKeyEvent(KeyEvent.changeAction(down, KeyEvent.ACTION_UP)) && accepted
    }
}
