# 录音与权限错误排查

App 中的语音输入先调用 `NativeSpeech.startRecording` 录制 AAC，再上传现有 `/api/transcribe`。聊天栏麦克风和顶部头像共用这条服务链。

此前原生录音启动异常会被吞掉，随后尝试 WebView 录音和系统 SpeechRecognizer。系统识别服务可能在 Relay 已有 `RECORD_AUDIO` 权限时返回权限错误，覆盖最初的录音异常。修复后 APK 原生录音错误直接显示，不再跳到其他授权体系。未配置转写服务器时仍保留原有系统识别路径，但已授权时不会再声称 Relay 缺少权限。

原生录音会完整尝试 16kHz、44.1kHz 和设备默认编码参数，必要时尝试另一个音源；每次失败均释放录音器并删除临时文件。之前只在 `setAudioSamplingRate` 抛错时切换，无法处理后续 `prepare` / `start` 才拒绝配置的设备。权限拒绝不会被反复重试。App 销毁时也会释放录音器。

新增 `npm run test:voice` 覆盖录音启动错误不被权限错误覆盖、真实拒绝授权、原生插件缺失、AAC 上传、重复停止、静音自动停止、转写失败和原系统识别路径。APK 工作流执行该组测试并编译原生代码。硬件录音效果仍需在实际手机上复验；这些测试没有模拟已经在用户手机上成功录音。

Android 参数校验说明：[MediaRecorder.setAudioSamplingRate](https://developer.android.com/reference/android/media/MediaRecorder#setAudioSamplingRate(int))。
