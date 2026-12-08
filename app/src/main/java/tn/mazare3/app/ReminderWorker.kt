package tn.mazare3.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.WorkManager
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.TimeUnit

/**
 * Posts one morning notification listing what the herd needs today.
 * The page writes the list into SharedPreferences through the JS bridge each time
 * it recomputes the day's tasks; this worker only reads and shows it, so it never
 * needs the WebView to be running.
 */
class ReminderWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {

    override fun doWork(): Result {
        val ctx = applicationContext
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(KEY_ON, false)) return Result.success()

        val raw = prefs.getString(KEY_DATA, null) ?: return Result.success()
        val title: String
        val body: String
        try {
            val items = JSONObject(raw).optJSONArray("items")
            if (items == null || items.length() == 0) return Result.success()
            val lines = ArrayList<String>()
            var late = 0
            for (i in 0 until items.length()) {
                val o = items.getJSONObject(i)
                if (o.optString("lvl") == "late") late++
                val n = o.optString("n")
                lines.add(if (n.isNotEmpty()) "• ${o.optString("title")} ($n)" else "• ${o.optString("title")}")
            }
            title = if (late > 0) "عندك $late حاجة متأخّرة" else "شنوّة لازم اليوم"
            body = lines.joinToString("\n")
        } catch (e: Exception) {
            return Result.success()
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) return Result.success()

        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "تذكير القطيع", NotificationManager.IMPORTANCE_DEFAULT)
                    .apply { description = "التلاقيح والولادات ومدّة الانتظار" }
            )
        }

        val open = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(body.lineSequence().first())
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(open)
            .build()

        try { NotificationManagerCompat.from(ctx).notify(NOTE_ID, n) } catch (e: SecurityException) { }
        return Result.success()
    }

    companion object {
        const val PREFS = "mazare3"
        const val KEY_ON = "notif_on"
        const val KEY_DATA = "reminders"
        private const val CHANNEL = "herd_daily"
        private const val NOTE_ID = 2601
        private const val WORK = "mazare3_daily"

        /** Schedules the 7am check, or cancels it. */
        fun apply(ctx: Context, on: Boolean) {
            val wm = WorkManager.getInstance(ctx)
            if (!on) { wm.cancelUniqueWork(WORK); return }
            val now = Calendar.getInstance()
            val next = Calendar.getInstance().apply {
                set(Calendar.HOUR_OF_DAY, 7); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0)
                if (before(now)) add(Calendar.DAY_OF_YEAR, 1)
            }
            val delay = next.timeInMillis - now.timeInMillis
            val req = PeriodicWorkRequestBuilder<ReminderWorker>(1, TimeUnit.DAYS)
                .setInitialDelay(delay, TimeUnit.MILLISECONDS)
                .build()
            wm.enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.UPDATE, req)
        }
    }
}
