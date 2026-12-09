package com.cchaha.mobile;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Insets;
import android.view.View;
import android.view.WindowInsets;
import android.widget.LinearLayout;
import androidx.test.platform.app.InstrumentationRegistry;
import junit.framework.TestCase;
import java.util.concurrent.atomic.AtomicReference;

public class WindowInsetsTest extends TestCase {
    public void testSystemInsetsAppliedOnlyOnceAndKeyboardStillReachesChildren() throws Exception {
        if (android.os.Build.VERSION.SDK_INT < 30) return;
        android.app.Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Activity activity = instrumentation.startActivitySync(intent);
        AtomicReference<WindowInsets> childInsets = new AtomicReference<>();
        int[] applied = new int[4];
        try {
            instrumentation.runOnMainSync(() -> {
                LinearLayout root = (LinearLayout) ((android.view.ViewGroup) activity.findViewById(android.R.id.content)).getChildAt(0);
                View probe = new View(activity);
                probe.setOnApplyWindowInsetsListener((view, insets) -> { childInsets.set(insets); return insets; });
                root.addView(probe, 0, new LinearLayout.LayoutParams(1, 1));
                WindowInsets input = new WindowInsets.Builder()
                    .setInsets(WindowInsets.Type.systemBars(), Insets.of(10, 35, 12, 24))
                    .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, 240)).build();
                root.dispatchApplyWindowInsets(input);
                applied[0] = root.getPaddingLeft(); applied[1] = root.getPaddingTop();
                applied[2] = root.getPaddingRight(); applied[3] = root.getPaddingBottom();
                root.removeView(probe);
            });
            assertEquals(10, applied[0]); assertEquals(35, applied[1]);
            assertEquals(12, applied[2]); assertTrue(applied[3] >= 24);
            assertNotNull(childInsets.get());
            assertEquals(Insets.NONE, childInsets.get().getInsets(WindowInsets.Type.systemBars()));
            assertEquals(240, childInsets.get().getInsets(WindowInsets.Type.ime()).bottom);
        } finally { instrumentation.runOnMainSync(activity::finish); }
    }
}
