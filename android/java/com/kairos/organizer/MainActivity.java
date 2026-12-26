package com.kairos.organizer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.IntentSender;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.util.LruCache;
import android.util.Size;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.Collator;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Kairos 照片整理器的 Android 容器。
 *
 * 界面仍由 assets/www 下的网页完成；这里负责所有真正碰系统相册的事情：
 *  - 读取 MediaStore 里的系统相册和照片；
 *  - 用原生 ImageDecoder 解码缩略图（包括 HEIC），再交给 WebView；
 *  - 通过 ContentResolver 修改照片的 RELATIVE_PATH（真正移动到另一个相册）；
 *  - 新建相册（小米/Redmi/POCO 为 Pictures/Gallery/owner/<名称>/，其它机型为 Pictures/<名称>/，优先自动探测已有目录）；
 *  - 通过系统授权弹窗获取修改/删除权限；
 *  - 删除照片走 MediaStore.createDeleteRequest，不静默删除。
 *
 * 所有照片数据都只在本机处理，不上传。
 */
public class MainActivity extends Activity {

    private static final String TAG = "KairosOrganizer";
    private static final int REQ_PERMISSION = 2001;
    private static final int REQ_WRITE = 2002;
    private static final int REQ_DELETE = 2003;
    private static final int REQ_BATCH_WRITE = 2004;
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + APP_HOST + "/index.html";
    private static final String BACKGROUND = "#F2F2F7";
    private static final String PREFS_NAME = "kairos";
    private static final String PREF_ALBUM_ROOT = "new_album_root";

    /** 1x1 透明 PNG，用来让 MediaStore 创建新相册目录。文件保持 pending，不会出现在相册里。 */
    private static final byte[] PLACEHOLDER_PNG = new byte[]{
            (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, (byte) 0xC4, (byte) 0x89,
            0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54,
            0x78, (byte) 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05,
            0x00, 0x01, 0x0D, 0x0A, 0x2D, (byte) 0xB4,
            0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
            (byte) 0xAE, 0x42, 0x60, (byte) 0x82
    };

    private static final String[] PROJECTION = new String[]{
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.Images.ImageColumns.BUCKET_DISPLAY_NAME,
            MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.Images.ImageColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.WIDTH,
            MediaStore.MediaColumns.HEIGHT
    };

    private WebView webView;
    private ContentResolver resolver;
    private Uri imagesCollection;
    private LruCache<String, byte[]> thumbCache;
    private final Object cacheLock = new Object();
    private final ExecutorService mediaExecutor = Executors.newSingleThreadExecutor();

    private volatile String pendingPermissionRequestId;
    private volatile PendingOp pendingWrite;
    private volatile String pendingBatchWriteRequestId;
    private volatile int pendingBatchWriteCount;
    private volatile String pendingDeleteRequestId;
    private volatile long pendingDeletePhotoId;

    // 系统授权 / 删除确认弹窗关闭后，WebView 偶尔会补发一次“晚到”的触摸事件；
    // 弹窗期间以及关闭后的保护期内直接吞掉触摸，避免误触相册或“下一张”。
    private static final long DIALOG_INPUT_GUARD_MS = 900L;
    private boolean systemDialogPending = false;
    private long inputGuardUntil = 0L;
    private boolean guardGestureActive = false;

    private static final class PhotoInfo {
        long id;
        String name;
        String relativePath;
        String bucketName;
        long dateTaken;
        long dateAdded;
        long size;
        String mime;
        int width;
        int height;
    }

    private static final class AlbumInfo {
        String id;
        String name;
        int count;
        long coverId;
    }

    private static final class PendingOp {
        String requestId;
        long photoId;
        String targetPath;
        String albumName;
        boolean isCreate;
        boolean consentRequested;
        Uri placeholderUri;

        PendingOp(String requestId, long photoId, String targetPath, String albumName, boolean isCreate) {
            this.requestId = requestId;
            this.photoId = photoId;
            this.targetPath = targetPath;
            this.albumName = albumName;
            this.isCreate = isCreate;
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 发布构建关闭 WebView 远程调试，避免 ADB 调试桥暴露本地页面和原生桥。
        WebView.setWebContentsDebuggingEnabled(false);

        resolver = getContentResolver();
        imagesCollection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        thumbCache = new LruCache<String, byte[]>(64 * 1024 * 1024) {
            @Override
            protected int sizeOf(String key, byte[] value) {
                return value.length;
            }
        };

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor(BACKGROUND));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor(BACKGROUND));
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);
        configureSystemBars();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " KairosOrganizer/0.1");

        // 相册排序和查看原图使用网页自己的长按手势；屏蔽 WebView 原生长按，
        // 避免弹出系统选字/上下文菜单，也防止原生手势打断网页的 pointer 事件。
        webView.setLongClickable(false);
        webView.setOnLongClickListener(v -> true);

        webView.addJavascriptInterface(new Bridge(), "__kairosNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                return !("https".equals(uri.getScheme()) && APP_HOST.equals(uri.getHost()));
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                Log.d(TAG, "JS " + message.messageLevel() + ": " + message.message()
                        + " (" + message.sourceId() + ":" + message.lineNumber() + ")");
                return true;
            }
        });

        webView.loadUrl(START_URL);
    }

    private void configureSystemBars() {
        Window window = getWindow();
        int background = Color.parseColor(BACKGROUND);
        window.setStatusBarColor(background);
        window.setNavigationBarColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(mask, mask);
            }
        }
    }

    @Override
    protected void onDestroy() {
        mediaExecutor.shutdownNow();
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.removeAllViews();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onResume() {
        super.onResume();
        noteSystemDialogClosed();
        if (webView != null) {
            webView.postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (webView != null) {
                        webView.evaluateJavascript(
                                "window.KairosApp && window.KairosApp.onResume && window.KairosApp.onResume();",
                                null);
                    }
                }
            }, 250);
        }
    }

    /** 系统弹窗结束（或界面回到前台）后，短时间内忽略 WebView 的触摸输入。 */
    private void noteSystemDialogClosed() {
        systemDialogPending = false;
        inputGuardUntil = SystemClock.uptimeMillis() + DIALOG_INPUT_GUARD_MS;
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        int action = ev.getActionMasked();
        if (guardGestureActive) {
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                guardGestureActive = false;
            }
            return true;
        }
        if (systemDialogPending || SystemClock.uptimeMillis() < inputGuardUntil) {
            // 把整个手势吞掉，直到手指抬起，避免只吞掉一半导致后面派生点击。
            guardGestureActive = action != MotionEvent.ACTION_UP && action != MotionEvent.ACTION_CANCEL;
            return true;
        }
        return super.dispatchTouchEvent(ev);
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(window.KairosApp && window.KairosApp.handleBack && window.KairosApp.handleBack()) ? 'handled' : 'exit'",
                value -> {
                    if (!"\"handled\"".equals(value)) {
                        finish();
                    }
                });
    }

    /* ======================================================================
       权限
       ====================================================================== */

    private String permissionState() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED) {
                return "full";
            }
            if (Build.VERSION.SDK_INT >= 34
                    && checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED) {
                return "partial";
            }
            return "none";
        }
        return checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
                ? "full" : "none";
    }

    private void requireReadPermission() {
        if ("none".equals(permissionState())) {
            throw new SecurityException("还没有授予照片访问权限");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        noteSystemDialogClosed();
        if (requestCode != REQ_PERMISSION) return;
        String requestId = pendingPermissionRequestId;
        pendingPermissionRequestId = null;
        String state = permissionState();
        JSONObject data = new JSONObject();
        try {
            data.put("state", state);
        } catch (JSONException ignored) {
        }
        sendResult(requestId, !"none".equals(state), data);
    }

    /* ======================================================================
       读取系统相册 / 照片
       ====================================================================== */

    private List<PhotoInfo> queryAllPhotos() {
        requireReadPermission();
        List<PhotoInfo> photos = new ArrayList<>();
        String selection = MediaStore.MediaColumns.IS_PENDING + "=0 AND "
                + MediaStore.MediaColumns.IS_TRASHED + "=0";
        try (Cursor cursor = resolver.query(
                imagesCollection, PROJECTION, selection, null,
                MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
            if (cursor == null) return photos;
            int idxId = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID);
            int idxName = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME);
            int idxBucket = cursor.getColumnIndexOrThrow(MediaStore.Images.ImageColumns.BUCKET_DISPLAY_NAME);
            int idxPath = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.RELATIVE_PATH);
            int idxTaken = cursor.getColumnIndexOrThrow(MediaStore.Images.ImageColumns.DATE_TAKEN);
            int idxAdded = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED);
            int idxSize = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE);
            int idxMime = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE);
            int idxWidth = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.WIDTH);
            int idxHeight = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.HEIGHT);
            while (cursor.moveToNext()) {
                String path = cursor.getString(idxPath);
                if (TextUtils.isEmpty(path)) continue;
                if (!path.endsWith("/")) path = path + "/";
                PhotoInfo p = new PhotoInfo();
                p.id = cursor.getLong(idxId);
                p.name = cursor.getString(idxName) == null ? "" : cursor.getString(idxName);
                p.bucketName = cursor.getString(idxBucket);
                if (TextUtils.isEmpty(p.bucketName)) p.bucketName = folderName(path);
                p.relativePath = path;
                p.dateTaken = cursor.getLong(idxTaken);
                p.dateAdded = cursor.getLong(idxAdded) * 1000L;
                p.dateTaken = p.dateTaken > 0 ? p.dateTaken : p.dateAdded;
                p.size = cursor.getLong(idxSize);
                p.mime = cursor.getString(idxMime) == null ? "" : cursor.getString(idxMime);
                p.width = cursor.getInt(idxWidth);
                p.height = cursor.getInt(idxHeight);
                photos.add(p);
            }
        }
        return photos;
    }

    private PhotoInfo queryPhoto(long id) {
        requireReadPermission();
        Uri uri = ContentUris.withAppendedId(imagesCollection, id);
        try (Cursor cursor = resolver.query(uri, PROJECTION, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) return null;
            PhotoInfo p = new PhotoInfo();
            p.id = cursor.getLong(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID));
            p.name = cursor.getString(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME));
            p.relativePath = cursor.getString(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.RELATIVE_PATH));
            p.bucketName = cursor.getString(cursor.getColumnIndexOrThrow(MediaStore.Images.ImageColumns.BUCKET_DISPLAY_NAME));
            if (TextUtils.isEmpty(p.bucketName)) p.bucketName = folderName(p.relativePath == null ? "" : p.relativePath);
            if (p.relativePath == null) p.relativePath = "";
            if (!p.relativePath.endsWith("/")) p.relativePath = p.relativePath + "/";
            p.dateTaken = cursor.getLong(cursor.getColumnIndexOrThrow(MediaStore.Images.ImageColumns.DATE_TAKEN));
            p.dateAdded = cursor.getLong(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)) * 1000L;
            p.dateTaken = p.dateTaken > 0 ? p.dateTaken : p.dateAdded;
            p.size = cursor.getLong(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE));
            p.mime = cursor.getString(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE));
            p.width = cursor.getInt(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.WIDTH));
            p.height = cursor.getInt(cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.HEIGHT));
            if (p.name == null) p.name = "";
            if (p.mime == null) p.mime = "";
            return p;
        }
    }

    private List<AlbumInfo> queryAlbums() {
        List<PhotoInfo> photos = queryAllPhotos();
        Map<String, AlbumInfo> map = new LinkedHashMap<>();
        for (PhotoInfo p : photos) {
            AlbumInfo album = map.get(p.relativePath);
            if (album == null) {
                album = new AlbumInfo();
                album.id = p.relativePath;
                album.name = p.bucketName;
                album.count = 0;
                album.coverId = p.id;
                map.put(p.relativePath, album);
            }
            album.count++;
        }
        List<AlbumInfo> albums = new ArrayList<>(map.values());
        final Collator collator = Collator.getInstance(Locale.CHINA);
        Collections.sort(albums, new Comparator<AlbumInfo>() {
            @Override
            public int compare(AlbumInfo a, AlbumInfo b) {
                int r = collator.compare(a.name == null ? "" : a.name, b.name == null ? "" : b.name);
                return r != 0 ? r : a.id.compareTo(b.id);
            }
        });
        return albums;
    }

    private static String folderName(String relativePath) {
        if (relativePath == null) return "";
        String p = relativePath;
        while (p.endsWith("/")) p = p.substring(0, p.length() - 1);
        int idx = p.lastIndexOf('/');
        return idx >= 0 ? p.substring(idx + 1) : p;
    }

    private JSONObject parseScope(String scopeJson) throws JSONException {
        JSONObject scope = TextUtils.isEmpty(scopeJson) ? new JSONObject() : new JSONObject(scopeJson);
        return scope;
    }

    private List<PhotoInfo> filteredPhotos(JSONObject scope) throws JSONException {
        String mode = scope.optString("mode", "time");
        long from = scope.has("from") ? scope.optLong("from") : Long.MIN_VALUE;
        long to = scope.has("to") ? scope.optLong("to") : Long.MAX_VALUE;
        long minSize = scope.optLong("minSize", 0L);
        long maxSize = scope.has("maxSize") ? scope.optLong("maxSize") : Long.MAX_VALUE;
        Set<String> albumSet = new HashSet<>();
        JSONArray albumArray = scope.optJSONArray("albums");
        if (albumArray != null) {
            for (int i = 0; i < albumArray.length(); i++) {
                String a = albumArray.optString(i, "");
                if (!a.isEmpty()) {
                    if (!a.endsWith("/")) a = a + "/";
                    albumSet.add(a);
                }
            }
        }

        List<PhotoInfo> all = queryAllPhotos();
        List<PhotoInfo> result = new ArrayList<>();
        for (PhotoInfo p : all) {
            boolean keep;
            if ("album".equals(mode)) {
                keep = albumSet.contains(p.relativePath);
            } else if ("size".equals(mode)) {
                keep = p.size >= minSize && p.size <= maxSize;
            } else if ("all".equals(mode)) {
                keep = true;
            } else {
                keep = p.dateTaken >= from && p.dateTaken <= to;
            }
            if (keep) result.add(p);
        }

        if ("size".equals(mode)) {
            Collections.sort(result, new Comparator<PhotoInfo>() {
                @Override
                public int compare(PhotoInfo a, PhotoInfo b) {
                    int r = Long.compare(b.size, a.size);
                    if (r != 0) return r;
                    r = Long.compare(b.dateTaken, a.dateTaken);
                    return r != 0 ? r : Long.compare(b.id, a.id);
                }
            });
        } else {
            Collections.sort(result, new Comparator<PhotoInfo>() {
                @Override
                public int compare(PhotoInfo a, PhotoInfo b) {
                    int r = Long.compare(b.dateTaken, a.dateTaken);
                    return r != 0 ? r : Long.compare(b.id, a.id);
                }
            });
        }
        return result;
    }

    private JSONObject albumJson(AlbumInfo a) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("id", a.id);
        o.put("name", a.name);
        o.put("count", a.count);
        o.put("cover", thumbUrl(a.coverId, 320));
        // Android 11+ 只允许把图片移到 DCIM / Pictures 下的相册；
        // 前端只把这些相册列为“放到相册”的目标，避免用户点了之后才报错。
        o.put("movable", isAllowedImageAlbumPath(a.id));
        return o;
    }

    private JSONObject photoJson(PhotoInfo p) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("id", p.id);
        o.put("name", p.name);
        o.put("path", p.relativePath);
        o.put("album", p.bucketName);
        o.put("date", p.dateTaken);
        o.put("size", p.size);
        o.put("mime", p.mime);
        o.put("width", p.width);
        o.put("height", p.height);
        o.put("thumb", thumbUrl(p.id, 360));
        o.put("preview", thumbUrl(p.id, 1600));
        return o;
    }

    private static String thumbUrl(long id, int size) {
        return "/__media/thumb/" + id + "?size=" + size;
    }

    private static JSONObject okObject() throws JSONException {
        JSONObject o = new JSONObject();
        o.put("ok", true);
        return o;
    }

    private static JSONObject errorObject(String code, String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", code);
            o.put("message", message == null ? "" : message);
        } catch (JSONException ignored) {
        }
        return o;
    }

    /* ======================================================================
       移动 / 新建相册 / 撤销所需的基础操作
       ====================================================================== */

    private static boolean isValidAlbumName(String name) {
        if (name == null) return false;
        String n = name.trim();
        if (n.isEmpty() || n.length() > 60) return false;
        if (n.equals(".") || n.equals("..")) return false;
        if (n.startsWith(".") || n.endsWith(".")) return false;
        for (int i = 0; i < n.length(); i++) {
            char c = n.charAt(i);
            if (c < 32 || "/\\:*?\"<>|".indexOf(c) >= 0) return false;
        }
        return true;
    }

    private static boolean isValidRelativePath(String path) {
        if (TextUtils.isEmpty(path)) return false;
        if (!path.endsWith("/") || path.startsWith("/") || path.contains("..") || path.contains("//")) return false;
        return path.matches("^[^/]+(/[^/]+)*/$");
    }

    private Uri createPlaceholder(String targetPath) throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, "kairos-placeholder-" + System.nanoTime() + ".png");
        values.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, targetPath);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = resolver.insert(imagesCollection, values);
        if (uri == null) throw new IOException("无法创建相册目录：" + targetPath);
        try (OutputStream out = resolver.openOutputStream(uri)) {
            if (out == null) throw new IOException("无法写入相册占位文件");
            out.write(PLACEHOLDER_PNG);
        }
        return uri;
    }

    /**
     * 占位图始终保持 pending，系统相册查询不到。
     * 小米相册需要这个“删除”事件来刷新相册，所以只对小米系真正删除；
     * 荣耀等系统会把 App 删除图片当成风险行为拦截并弹通知，这里只丢弃引用，
     * pending 项会由系统在过期后自动清理。
     */
    private void cleanupPlaceholder(PendingOp op) {
        if (op == null || op.placeholderUri == null) return;
        Uri uri = op.placeholderUri;
        op.placeholderUri = null;
        if (!isXiaomiFamily()) return;
        try {
            resolver.delete(uri, null, null);
        } catch (Exception e) {
            Log.w(TAG, "删除占位文件失败", e);
        }
    }

    private boolean albumExists(String targetPath) {
        if ("none".equals(permissionState())) return false;
        for (AlbumInfo a : queryAlbums()) {
            if (a.id.equalsIgnoreCase(targetPath)) return true;
        }
        return false;
    }

    private boolean albumNameExists(String albumName) {
        if ("none".equals(permissionState())) return false;
        for (AlbumInfo a : queryAlbums()) {
            if (a.name != null && a.name.trim().equalsIgnoreCase(albumName)) return true;
        }
        return false;
    }

    /**
     * 新建相册时使用的根目录（以 / 结尾）。
     *
     * 优先使用用户在设置里保存的自定义路径（相对内部存储，如 Pictures/Gallery/owner）；
     * 留空/恢复自动时：小米/Redmi/POCO 的系统相册会把用户在相册里新建的相册存到
     * Pictures/Gallery/owner/<相册名>/ 下，Kairos 新建相册也写到同一个根目录。
     * 目录名先根据设备上已有的相册自动探测（Pictures/Gallery/<目录>/<相册>/），
     * 探测不到再按厂商回退。
     *
     * 其它品牌经查：华为/荣耀、OPPO/一加/realme、vivo/iQOO 的自建相册可以使用
     * Pictures/ 下的普通文件夹；三星相册和 Google 相册的“相册”只存在于相册 App
     * 自己的数据库里（无法用文件夹表示），新建文件夹时它们也会作为“文件夹相册”
     * 显示。所以这些品牌统一用 Pictures/<相册名>/。
     *
     * 注意：小米相册的 owner 目录由小米相册自己的数据库管理，第三方 App 直接写入后
     * 系统相册可能不会立刻显示；Kairos 会提示用户强制系统相册重新扫描文件夹。
     */
    /**
     * Android 11+ 的 MediaStore 对图片只允许放在 DCIM 或 Pictures 这两个顶级目录下
     * （真机错误：allowed directories are [DCIM, Pictures]）。这里同时用于新建相册根目录
     * 和已有相册目标路径的校验，避免 OPPO/一加等机型出现英文的 “Primary directory … not allowed”。
     */
    private static boolean isAllowedImageAlbumPath(String path) {
        if (TextUtils.isEmpty(path)) return false;
        int slash = path.indexOf('/');
        if (slash <= 0) return false;
        String top = path.substring(0, slash);
        return "Pictures".equalsIgnoreCase(top) || "DCIM".equalsIgnoreCase(top);
    }

    private String savedAlbumRoot() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String v = prefs.getString(PREF_ALBUM_ROOT, "");
            if (TextUtils.isEmpty(v)) return "";
            String normalized = normalizeAlbumRoot(v);
            if (normalized.isEmpty() || !isValidRelativePath(normalized) || !isAllowedImageAlbumPath(normalized)) {
                // 旧版本可能保存过 MyFiles/ 等不被系统允许的路径；直接丢掉，回退到自动识别
                prefs.edit().remove(PREF_ALBUM_ROOT).apply();
                return "";
            }
            return normalized;
        } catch (Exception e) {
            return "";
        }
    }

    private static String normalizeAlbumRoot(String raw) {
        if (raw == null) return "";
        String r = raw.trim().replace('\\', '/');
        if (r.isEmpty()) return "";
        String lower = r.toLowerCase(Locale.ROOT);
        // 允许用户直接粘贴内部存储绝对路径
        for (String prefix : new String[]{
                "/storage/emulated/0/", "storage/emulated/0/", "/sdcard/", "sdcard/",
                "/myfiles/", "myfiles/", "手机存储/", "内部存储/"
        }) {
            if (lower.startsWith(prefix)) {
                r = r.substring(prefix.length());
                lower = r.toLowerCase(Locale.ROOT);
            }
        }
        while (r.startsWith("/")) r = r.substring(1);
        while (r.endsWith("/")) r = r.substring(0, r.length() - 1);
        if (r.isEmpty()) return "";
        return r + "/";
    }

    private String autoAlbumRoot() {
        if ("full".equals(permissionState()) || "partial".equals(permissionState())) {
            Map<String, Integer> galleryDirs = new LinkedHashMap<>();
            for (AlbumInfo a : queryAlbums()) {
                String id = a.id;
                if (id == null || !id.startsWith("Pictures/Gallery/")) continue;
                String rest = id.substring("Pictures/Gallery/".length());
                int slash = rest.indexOf('/');
                // 需要 Gallery/<目录>/<相册>/ 这种层级，避免把 Gallery 下的普通文件夹误当根目录
                if (slash <= 0 || rest.indexOf('/', slash + 1) < 0) continue;
                String seg = rest.substring(0, slash);
                Integer n = galleryDirs.get(seg);
                galleryDirs.put(seg, n == null ? 1 : n + 1);
            }
            String bestSeg = null;
            int bestCount = 0;
            for (Map.Entry<String, Integer> e : galleryDirs.entrySet()) {
                if (e.getValue() > bestCount) {
                    bestCount = e.getValue();
                    bestSeg = e.getKey();
                }
            }
            if (bestSeg != null) return "Pictures/Gallery/" + bestSeg + "/";
        }
        if (isXiaomiFamily()) return "Pictures/Gallery/owner/";
        return "Pictures/";
    }

    /** 小米/Redmi/POCO 相册的刷新和“我的相册”目录规则与其它品牌不同。 */
    private static boolean isXiaomiFamily() {
        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase(Locale.ROOT);
        return manufacturer.contains("xiaomi") || manufacturer.contains("redmi") || manufacturer.contains("poco");
    }

    private String newAlbumRoot() {
        String custom = savedAlbumRoot();
        if (!custom.isEmpty()) return custom;
        return autoAlbumRoot();
    }

    private static String stripTrailingSlash(String path) {
        if (path == null) return "";
        String p = path;
        while (p.endsWith("/")) p = p.substring(0, p.length() - 1);
        return p;
    }

    private void putAlbumRootInfo(JSONObject o) throws JSONException {
        String custom = savedAlbumRoot();
        String auto = autoAlbumRoot();
        String root = custom.isEmpty() ? auto : custom;
        o.put("albumRoot", stripTrailingSlash(root));
        o.put("albumRootAuto", stripTrailingSlash(auto));
        o.put("albumRootCustom", stripTrailingSlash(custom));
    }

    private void executeMove(final PendingOp op) {
        try {
            requireReadPermission();
            if (!isValidRelativePath(op.targetPath)) {
                cleanupPlaceholder(op);
                sendError(op.requestId, "bad_target", "目标相册路径不合法");
                return;
            }
            if (!isAllowedImageAlbumPath(op.targetPath)) {
                cleanupPlaceholder(op);
                sendError(op.requestId, "bad_target", "图片只能移动到 DCIM 或 Pictures 目录下");
                return;
            }
            PhotoInfo info = queryPhoto(op.photoId);
            if (info == null) {
                cleanupPlaceholder(op);
                sendError(op.requestId, "not_found", "这张照片已经不在相册里了");
                return;
            }
            if (info.relativePath.equals(op.targetPath)) {
                cleanupPlaceholder(op);
                JSONObject data = new JSONObject();
                data.put("photoId", op.photoId);
                data.put("from", info.relativePath);
                data.put("to", op.targetPath);
                data.put("name", info.name);
                data.put("already", true);
                if (op.isCreate && op.albumName != null) data.put("albumName", op.albumName);
                sendResult(op.requestId, true, data);
                return;
            }

            Uri uri = ContentUris.withAppendedId(imagesCollection, op.photoId);
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, op.targetPath);
            int updated = resolver.update(uri, values, null, null);
            if (updated <= 0) throw new IOException("系统没有更新这张照片（可能已被删除或移动）");

            cleanupPlaceholder(op);
            nudgeGalleryRefresh(op.targetPath);
            JSONObject data = new JSONObject();
            data.put("photoId", op.photoId);
            data.put("from", info.relativePath);
            data.put("to", op.targetPath);
            data.put("name", info.name);
            data.put("mime", info.mime);
            data.put("albumName", op.albumName != null ? op.albumName : info.bucketName);
            data.put("already", false);
            sendResult(op.requestId, true, data);
        } catch (SecurityException e) {
            Log.w(TAG, "move needs consent or permission", e);
            if (op.consentRequested) {
                cleanupPlaceholder(op);
                sendError(op.requestId, "consent_not_granted", "系统没有授予修改权限");
                return;
            }
            op.consentRequested = true;
            requestWriteConsent(op);
        } catch (Exception e) {
            Log.e(TAG, "move failed", e);
            cleanupPlaceholder(op);
            sendError(op.requestId, "move_failed", friendlyMessage(e));
        }
    }

    private void requestWriteConsent(final PendingOp op) {
        final Uri uri = ContentUris.withAppendedId(imagesCollection, op.photoId);
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    pendingWrite = op;
                    PendingIntent pendingIntent = MediaStore.createWriteRequest(
                            resolver, Collections.singletonList(uri));
                    systemDialogPending = true;
                    startIntentSenderForResult(pendingIntent.getIntentSender(), REQ_WRITE, null, 0, 0, 0);
                } catch (Exception e) {
                    Log.e(TAG, "request write consent failed", e);
                    systemDialogPending = false;
                    pendingWrite = null;
                    cleanupPlaceholder(op);
                    sendError(op.requestId, "consent_failed", friendlyMessage(e));
                }
            }
        });
    }

    /**
     * 小米相册等系统相册只对 MediaStore 的“删除”事件立即刷新相册列表，
     * 单纯更新 RELATIVE_PATH 后相册缓存不会跟着变（真机已验证）。
     * 这里在目标相册插入一张极小的临时图，完成写入后立刻删除，
     * 借这个删除事件让系统相册重新读取 MediaStore；临时图不会留在相册里。
     */
    private void nudgeGalleryRefresh(String albumPath) {
        // 只有小米相册确认是“等删除事件才刷新”的逻辑；其它品牌直接把照片
        // RELATIVE_PATH 更新后就会刷新，不需要这个删除动作，也避免被荣耀安全当成删图拦截。
        if (!isXiaomiFamily()) return;
        Uri uri = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, "kairos-refresh-" + System.nanoTime() + ".png");
            values.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, albumPath);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            uri = resolver.insert(imagesCollection, values);
            if (uri == null) return;
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out != null) out.write(PLACEHOLDER_PNG);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            resolver.delete(uri, null, null);
        } catch (Exception e) {
            Log.w(TAG, "gallery refresh nudge failed", e);
            if (uri != null) {
                try {
                    resolver.delete(uri, null, null);
                } catch (Exception ignored) {
                }
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        noteSystemDialogClosed();
        if (requestCode == REQ_WRITE) {
            final PendingOp op = pendingWrite;
            pendingWrite = null;
            if (op == null) return;
            if (resultCode == RESULT_OK) {
                mediaExecutor.execute(new Runnable() {
                    @Override
                    public void run() {
                        executeMove(op);
                    }
                });
            } else {
                mediaExecutor.execute(new Runnable() {
                    @Override
                    public void run() {
                        cleanupPlaceholder(op);
                        sendError(op.requestId, "consent_cancelled", "你没有允许修改这张照片");
                    }
                });
            }
            return;
        }
        if (requestCode == REQ_BATCH_WRITE) {
            String requestId = pendingBatchWriteRequestId;
            int count = pendingBatchWriteCount;
            pendingBatchWriteRequestId = null;
            pendingBatchWriteCount = 0;
            if (requestId == null) return;
            if (resultCode == RESULT_OK) {
                JSONObject payload = new JSONObject();
                try {
                    payload.put("granted", true);
                    payload.put("count", count);
                } catch (JSONException ignored) {
                }
                sendResult(requestId, true, payload);
            } else {
                sendError(requestId, "consent_cancelled", "你没有允许修改这些照片");
            }
            return;
        }
        if (requestCode == REQ_DELETE) {
            String requestId = pendingDeleteRequestId;
            long photoId = pendingDeletePhotoId;
            pendingDeleteRequestId = null;
            pendingDeletePhotoId = 0;
            if (requestId == null) return;
            if (resultCode == RESULT_OK) {
                JSONObject payload = new JSONObject();
                try {
                    payload.put("photoId", photoId);
                } catch (JSONException ignored) {
                }
                sendResult(requestId, true, payload);
            } else {
                sendError(requestId, "delete_cancelled", "你取消了删除");
            }
        }
    }

    private static String friendlyMessage(Exception e) {
        String m = e.getMessage();
        if (m == null || m.isEmpty()) return e.getClass().getSimpleName();
        if (m.contains("Primary directory") || m.contains("allowed directories")) {
            return "这个位置系统不允许放图片（只能放在 DCIM 或 Pictures 下），请在设置里修改新建相册位置";
        }
        return m;
    }

    /* ======================================================================
       JS 桥：读取（同步返回 JSON）与操作（异步回调）
       ====================================================================== */

    public final class Bridge {

        @JavascriptInterface
        public String getStatus() {
            JSONObject o = new JSONObject();
            try {
                o.put("ok", true);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("permission", permissionState());
                o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                o.put("app", appVersionName());
                o.put("albumRoot", "Pictures");
                try {
                    putAlbumRootInfo(o);
                } catch (Exception ignored) {
                }
            } catch (JSONException ignored) {
            }
            return o.toString();
        }

        @JavascriptInterface
        public String setAlbumRoot(String root) {
            try {
                String input = root == null ? "" : root.trim();
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                if (input.isEmpty() || "auto".equalsIgnoreCase(input)) {
                    prefs.edit().remove(PREF_ALBUM_ROOT).apply();
                } else {
                    String normalized = normalizeAlbumRoot(input);
                    if (normalized.isEmpty() || !isValidRelativePath(normalized)) {
                        return errorObject("bad_album_root", "路径不合法：请输入手机内部存储里的相对路径，例如 Pictures/Gallery/owner").toString();
                    }
                    if (!isAllowedImageAlbumPath(normalized)) {
                        return errorObject("bad_album_root", "图片相册只能放在 DCIM 或 Pictures 目录下，例如 Pictures 或 Pictures/Gallery/owner").toString();
                    }
                    prefs.edit().putString(PREF_ALBUM_ROOT, normalized).apply();
                }
                JSONObject o = okObject();
                putAlbumRootInfo(o);
                return o.toString();
            } catch (Exception e) {
                Log.e(TAG, "setAlbumRoot failed", e);
                return errorObject("set_album_root_failed", friendlyMessage(e)).toString();
            }
        }

        @JavascriptInterface
        public String listAlbums() {
            try {
                JSONArray arr = new JSONArray();
                for (AlbumInfo a : queryAlbums()) arr.put(albumJson(a));
                JSONObject o = okObject();
                o.put("albums", arr);
                return o.toString();
            } catch (Exception e) {
                Log.e(TAG, "listAlbums failed", e);
                return errorObject("list_albums_failed", friendlyMessage(e)).toString();
            }
        }

        @JavascriptInterface
        public String getScopeSummary(String scopeJson) {
            try {
                JSONObject scope = parseScope(scopeJson);
                List<PhotoInfo> list = filteredPhotos(scope);
                long total = 0;
                for (PhotoInfo p : list) total += p.size;
                JSONObject o = okObject();
                o.put("count", list.size());
                o.put("totalSize", total);
                return o.toString();
            } catch (Exception e) {
                Log.e(TAG, "getScopeSummary failed", e);
                return errorObject("scope_failed", friendlyMessage(e)).toString();
            }
        }

        @JavascriptInterface
        public String listPhotos(String scopeJson) {
            try {
                JSONObject scope = parseScope(scopeJson);
                List<PhotoInfo> list = filteredPhotos(scope);
                JSONArray arr = new JSONArray();
                long total = 0;
                for (PhotoInfo p : list) {
                    arr.put(photoJson(p));
                    total += p.size;
                }
                JSONObject o = okObject();
                o.put("count", list.size());
                o.put("totalSize", total);
                o.put("photos", arr);
                return o.toString();
            } catch (Exception e) {
                Log.e(TAG, "listPhotos failed", e);
                return errorObject("list_photos_failed", friendlyMessage(e)).toString();
            }
        }

        @JavascriptInterface
        public void requestPermission(final String requestId) {
            final String state = permissionState();
            if ("full".equals(state)) {
                JSONObject data = new JSONObject();
                try {
                    data.put("state", state);
                } catch (JSONException ignored) {
                }
                sendResult(requestId, true, data);
                return;
            }
            pendingPermissionRequestId = requestId;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    String[] perms;
                    if (Build.VERSION.SDK_INT >= 34) {
                        perms = new String[]{
                                Manifest.permission.READ_MEDIA_IMAGES,
                                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
                        };
                    } else if (Build.VERSION.SDK_INT >= 33) {
                        perms = new String[]{Manifest.permission.READ_MEDIA_IMAGES};
                    } else {
                        perms = new String[]{Manifest.permission.READ_EXTERNAL_STORAGE};
                    }
                    systemDialogPending = true;
                    requestPermissions(perms, REQ_PERMISSION);
                }
            });
        }

        @JavascriptInterface
        public void movePhoto(final String requestId, final String photoIdArg, final String targetPath) {
            mediaExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (pendingWrite != null) {
                            sendError(requestId, "busy", "上一项操作还在等待系统确认");
                            return;
                        }
                        long id = Long.parseLong(photoIdArg);
                        if (!isValidRelativePath(targetPath)) {
                            sendError(requestId, "bad_target", "目标相册路径不合法");
                            return;
                        }
                        PendingOp op = new PendingOp(requestId, id, targetPath, null, false);
                        executeMove(op);
                    } catch (Exception e) {
                        Log.e(TAG, "movePhoto failed", e);
                        sendError(requestId, "bad_request", friendlyMessage(e));
                    }
                }
            });
        }

        @JavascriptInterface
        public void createAlbumAndMove(final String requestId, final String albumNameArg, final String photoIdArg) {
            mediaExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (pendingWrite != null) {
                            sendError(requestId, "busy", "上一项操作还在等待系统确认");
                            return;
                        }
                        long id = Long.parseLong(photoIdArg);
                        String albumName = albumNameArg == null ? "" : albumNameArg.trim();
                        if (!isValidAlbumName(albumName)) {
                            sendError(requestId, "bad_album_name", "相册名称不合法（不能为空、不能包含 / \\ : * ? \" < > |）");
                            return;
                        }
                        String targetPath = newAlbumRoot() + albumName + "/";
                        if (!isValidRelativePath(targetPath)) {
                            sendError(requestId, "bad_target", "目标相册路径不合法");
                            return;
                        }
                        if (!isAllowedImageAlbumPath(targetPath)) {
                            sendError(requestId, "bad_target", "图片相册只能放在 DCIM 或 Pictures 目录下，请在设置里修改新建相册位置");
                            return;
                        }
                        if (albumExists(targetPath) || albumNameExists(albumName)) {
                            sendError(requestId, "album_exists", "已经有同名相册");
                            return;
                        }
                        PendingOp op = new PendingOp(requestId, id, targetPath, albumName, true);
                        op.placeholderUri = createPlaceholder(targetPath);
                        executeMove(op);
                    } catch (Exception e) {
                        Log.e(TAG, "createAlbumAndMove failed", e);
                        sendError(requestId, "create_album_failed", friendlyMessage(e));
                    }
                }
            });
        }

        /**
         * 一次系统弹窗，为本次整理范围内的照片申请修改权限。
         * 授权后，在同一进程内移动/撤销这些照片不再逐张弹窗。
         */
        @JavascriptInterface
        public void requestWriteAccess(final String requestId, final String photoIdsJson) {
            mediaExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        JSONArray ids = new JSONArray(photoIdsJson == null ? "[]" : photoIdsJson);
                        final ArrayList<Uri> uris = new ArrayList<>();
                        for (int i = 0; i < ids.length(); i++) {
                            long id = ids.optLong(i, -1L);
                            if (id > 0) uris.add(ContentUris.withAppendedId(imagesCollection, id));
                        }
                        if (uris.isEmpty()) {
                            sendError(requestId, "no_photos", "范围内没有照片");
                            return;
                        }
                        final int count = uris.size();
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                try {
                                    if (pendingBatchWriteRequestId != null) {
                                        sendError(requestId, "busy", "上一项授权还在等待系统确认");
                                        return;
                                    }
                                    pendingBatchWriteRequestId = requestId;
                                    pendingBatchWriteCount = count;
                                    PendingIntent pendingIntent = MediaStore.createWriteRequest(resolver, uris);
                                    systemDialogPending = true;
                                    startIntentSenderForResult(pendingIntent.getIntentSender(), REQ_BATCH_WRITE, null, 0, 0, 0);
                                } catch (Exception e) {
                                    systemDialogPending = false;
                                    pendingBatchWriteRequestId = null;
                                    pendingBatchWriteCount = 0;
                                    Log.e(TAG, "requestWriteAccess failed", e);
                                    sendError(requestId, "consent_failed", friendlyMessage(e));
                                }
                            }
                        });
                    } catch (Exception e) {
                        Log.e(TAG, "requestWriteAccess parse failed", e);
                        sendError(requestId, "bad_request", friendlyMessage(e));
                    }
                }
            });
        }

        @JavascriptInterface
        public void deletePhoto(final String requestId, final String photoIdArg) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        final long id = Long.parseLong(photoIdArg);
                        if (pendingDeleteRequestId != null) {
                            sendError(requestId, "busy", "上一项删除还在等待系统确认");
                            return;
                        }
                        Uri uri = ContentUris.withAppendedId(imagesCollection, id);
                        pendingDeleteRequestId = requestId;
                        pendingDeletePhotoId = id;
                        PendingIntent pendingIntent = MediaStore.createDeleteRequest(
                                resolver, Collections.singletonList(uri));
                        systemDialogPending = true;
                        startIntentSenderForResult(pendingIntent.getIntentSender(), REQ_DELETE, null, 0, 0, 0);
                    } catch (Exception e) {
                        systemDialogPending = false;
                        pendingDeleteRequestId = null;
                        pendingDeletePhotoId = 0;
                        Log.e(TAG, "deletePhoto failed", e);
                        sendError(requestId, "delete_failed", friendlyMessage(e));
                    }
                }
            });
        }

        @JavascriptInterface
        public void openAppSettings() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        intent.setData(Uri.fromParts("package", getPackageName(), null));
                        startActivity(intent);
                    } catch (Exception e) {
                        Log.e(TAG, "openAppSettings failed", e);
                    }
                }
            });
        }

        /** 用系统浏览器打开 https 链接（GitHub 主页 / 仓库 / 新版本下载页）。 */
        @JavascriptInterface
        public void openExternal(final String url) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Uri uri = Uri.parse(url == null ? "" : url);
                        if (!"https".equals(uri.getScheme()) || uri.getHost() == null) return;
                        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                        intent.addCategory(Intent.CATEGORY_BROWSABLE);
                        startActivity(intent);
                    } catch (Exception e) {
                        Log.w(TAG, "openExternal failed", e);
                    }
                }
            });
        }
    }

    private String appVersionName() {
        try {
            String version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            return version == null ? "" : version;
        } catch (Exception e) {
            return "";
        }
    }

    /* ======================================================================
       异步回调
       ====================================================================== */

    private void sendResult(String requestId, boolean ok, JSONObject data) {
        if (requestId == null) return;
        JSONObject out = new JSONObject();
        try {
            out.put("ok", ok);
            if (data != null) out.put("data", data);
        } catch (JSONException ignored) {
        }
        final String js = "window.KairosBridge && window.KairosBridge._onResult("
                + JSONObject.quote(requestId) + "," + out.toString() + ");";
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null) webView.evaluateJavascript(js, null);
            }
        });
    }

    private void sendError(String requestId, String code, String message) {
        sendResult(requestId, false, errorObject(code, message));
    }

    /* ======================================================================
       WebView 资源：本地页面 + 原生缩略图
       ====================================================================== */

    private WebResourceResponse serveRequest(Uri uri) {
        if (uri == null || !"https".equals(uri.getScheme()) || !APP_HOST.equals(uri.getHost())) {
            return null;
        }
        String path = uri.getPath();
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        if (path.startsWith("/__media/thumb/")) {
            return serveThumb(uri, path);
        }
        if (path.startsWith("/__media/original/")) {
            return serveOriginal(path);
        }
        return serveAsset(path);
    }

    private WebResourceResponse serveThumb(Uri uri, String path) {
        if (path.contains("..")) return statusResponse(400, "Bad request");
        String idPart = path.substring("/__media/thumb/".length());
        if (idPart.endsWith("/")) idPart = idPart.substring(0, idPart.length() - 1);
        if (!idPart.matches("\\d+")) return statusResponse(404, "Not found");
        long id;
        try {
            id = Long.parseLong(idPart);
        } catch (NumberFormatException e) {
            return statusResponse(404, "Not found");
        }
        int size;
        try {
            size = Integer.parseInt(uri.getQueryParameter("size"));
        } catch (Exception e) {
            size = 360;
        }
        size = Math.max(64, Math.min(2048, size));
        if ("none".equals(permissionState())) return statusResponse(403, "Permission required");

        byte[] bytes = loadThumbBytes(id, size);
        if (bytes == null) return statusResponse(404, "Not found");
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "public, max-age=86400");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("image/jpeg", null, 200, "OK", headers,
                new ByteArrayInputStream(bytes));
    }

    private byte[] loadThumbBytes(long id, int size) {
        String key = id + "@" + size;
        synchronized (cacheLock) {
            byte[] cached = thumbCache.get(key);
            if (cached != null) return cached;
        }
        Bitmap bitmap = null;
        try {
            Uri contentUri = ContentUris.withAppendedId(imagesCollection, id);
            final int target = size;
            ImageDecoder.Source source = ImageDecoder.createSource(resolver, contentUri);
            bitmap = ImageDecoder.decodeBitmap(source, new ImageDecoder.OnHeaderDecodedListener() {
                @Override
                public void onHeaderDecoded(ImageDecoder decoder, ImageDecoder.ImageInfo info,
                                            ImageDecoder.Source src) {
                    Size dims = info.getSize();
                    float scale = Math.min(1f, (float) target / Math.max(dims.getWidth(), dims.getHeight()));
                    int w = Math.max(1, Math.round(dims.getWidth() * scale));
                    int h = Math.max(1, Math.round(dims.getHeight() * scale));
                    decoder.setTargetSize(w, h);
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    decoder.setMemorySizePolicy(ImageDecoder.MEMORY_POLICY_LOW_RAM);
                }
            });
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.JPEG, size <= 400 ? 84 : 90, out);
            byte[] bytes = out.toByteArray();
            synchronized (cacheLock) {
                thumbCache.put(key, bytes);
            }
            return bytes;
        } catch (Exception e) {
            Log.e(TAG, "decode thumb failed id=" + id + " size=" + size, e);
            return null;
        } finally {
            if (bitmap != null) bitmap.recycle();
        }
    }

    private WebResourceResponse serveOriginal(String path) {
        if (path.contains("..")) return statusResponse(400, "Bad request");
        String idPart = path.substring("/__media/original/".length());
        if (idPart.endsWith("/")) idPart = idPart.substring(0, idPart.length() - 1);
        if (!idPart.matches("\\d+")) return statusResponse(404, "Not found");
        long id;
        try {
            id = Long.parseLong(idPart);
        } catch (NumberFormatException e) {
            return statusResponse(404, "Not found");
        }
        if ("none".equals(permissionState())) return statusResponse(403, "Permission required");

        Uri contentUri = ContentUris.withAppendedId(imagesCollection, id);
        String mime = null;
        try {
            mime = resolver.getType(contentUri);
        } catch (Exception e) {
            Log.w(TAG, "getType failed id=" + id, e);
        }
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "public, max-age=3600");
        headers.put("X-Content-Type-Options", "nosniff");
        try {
            boolean webSafe = "image/jpeg".equals(mime) || "image/png".equals(mime)
                    || "image/webp".equals(mime) || "image/gif".equals(mime);
            if (webSafe) {
                InputStream stream = resolver.openInputStream(contentUri);
                if (stream == null) return statusResponse(404, "Not found");
                return new WebResourceResponse(mime, null, 200, "OK", headers, stream);
            }
            byte[] bytes = decodeOriginalBytes(id);
            if (bytes == null) return statusResponse(404, "Not found");
            return new WebResourceResponse("image/jpeg", null, 200, "OK", headers,
                    new ByteArrayInputStream(bytes));
        } catch (Exception e) {
            Log.e(TAG, "serve original failed id=" + id, e);
            return statusResponse(404, "Not found");
        }
    }

    private byte[] decodeOriginalBytes(long id) {
        Bitmap bitmap = null;
        try {
            Uri contentUri = ContentUris.withAppendedId(imagesCollection, id);
            ImageDecoder.Source source = ImageDecoder.createSource(resolver, contentUri);
            bitmap = ImageDecoder.decodeBitmap(source, new ImageDecoder.OnHeaderDecodedListener() {
                @Override
                public void onHeaderDecoded(ImageDecoder decoder, ImageDecoder.ImageInfo info,
                                            ImageDecoder.Source src) {
                    Size dims = info.getSize();
                    int longest = Math.max(dims.getWidth(), dims.getHeight());
                    if (longest > 4096) {
                        float scale = 4096f / longest;
                        int w = Math.max(1, Math.round(dims.getWidth() * scale));
                        int h = Math.max(1, Math.round(dims.getHeight() * scale));
                        decoder.setTargetSize(w, h);
                    }
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    decoder.setMemorySizePolicy(ImageDecoder.MEMORY_POLICY_LOW_RAM);
                }
            });
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.JPEG, 94, out);
            return out.toByteArray();
        } catch (Exception e) {
            Log.e(TAG, "decode original failed id=" + id, e);
            return null;
        } finally {
            if (bitmap != null) bitmap.recycle();
        }
    }

    private WebResourceResponse serveAsset(String path) {
        if (path.contains("..")) return statusResponse(404, "Not found");
        InputStream stream;
        try {
            stream = getAssets().open("www" + path);
        } catch (IOException e) {
            return statusResponse(404, "Not found");
        }
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse(guessMimeType(path), "UTF-8", 200, "OK", headers, stream);
    }

    private WebResourceResponse statusResponse(int status, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
                "text/plain", "UTF-8", status, message, headers,
                new ByteArrayInputStream(message.getBytes(StandardCharsets.UTF_8)));
    }

    private static String guessMimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".gif")) return "image/gif";
        return "application/octet-stream";
    }
}
