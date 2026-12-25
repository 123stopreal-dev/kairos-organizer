# Kairos · 照片整理器

<img src="docs/icon-preview.png" width="96" alt="Kairos 图标">

一个 Android 本地照片整理工具：先选范围，再一张张把照片**真正移动**到目标相册。不联网、不上传，所有数据留在手机。

## 功能

- 按时间 / 大小 / 来源相册选择范围
- 点相册移动照片，自动翻到下一张
- 「上一张」撤销上一步；「下一张」跳过
- 左右滑动切换；长按预览查看原图，支持双指缩放
- 手动跳转到第 N 张
- 长按相册约 0.7 秒排序，点「完成」保存
- 相册设置：App 内个性名称和封面
- 新建相册、删除当前照片

## 安装

下载 [Releases](https://github.com/123stopreal-dev/kairos-organizer/releases) 里的 APK，或使用仓库中的 `dist/KairosOrganizer.apk`：

```bash
adb install -r KairosOrganizer.apk
```

首次打开选择「允许访问全部照片」；每次开始整理前，系统会请求一次批量修改授权。

## 构建

需要 JDK、Android SDK（build-tools + platform）和 Python 3：

```bash
python android/build_apk.py
```

签名密钥在 `android/keystore/`（不提交）。口令通过环境变量 `KAIROS_ORGANIZER_KEYSTORE_PASSWORD` 或本地 `android/keystore/password.txt` 提供。

## 注意

- 只处理图片，不支持视频；只处理主存储。
- 删除不可撤销；移动可以撤销。
- 应用通过 `MediaStore` 修改照片位置，是移动不是复制。
- 需要「照片和视频」全部访问权限。
