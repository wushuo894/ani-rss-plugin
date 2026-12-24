package ani.rss.notification;

import ani.rss.commons.FileUtils;
import ani.rss.commons.GsonStatic;
import ani.rss.entity.Ani;
import ani.rss.entity.NotificationConfig;
import ani.rss.entity.web.Header;
import ani.rss.enums.NotificationStatusEnum;
import ani.rss.enums.StringEnum;
import ani.rss.notification.openlist.OpenListConfig;
import ani.rss.notification.openlist.OpenListFileInfo;
import ani.rss.notification.openlist.OpenListUtil;
import ani.rss.service.DownloadService;
import ani.rss.util.basic.HttpReq;
import cn.hutool.core.io.FileUtil;
import cn.hutool.core.io.resource.ResourceUtil;
import cn.hutool.core.lang.Assert;
import cn.hutool.core.map.MapUtil;
import cn.hutool.core.util.ObjectUtil;
import cn.hutool.core.util.ReUtil;
import cn.hutool.core.util.StrUtil;
import cn.hutool.core.util.URLUtil;
import cn.hutool.extra.spring.SpringUtil;
import cn.hutool.http.HttpConfig;
import com.google.gson.JsonObject;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/** 下载完成后按订阅的上传路径将视频与字幕发送到 OpenList。 */
@Slf4j
@Component
public class OpenListUploadPluginNotification implements BaseNotification {
    /**
     * 测试
     *
     * @param notificationConfig     通知配置
     * @param ani                    订阅
     * @param text                   通知内容
     * @param notificationStatusEnum 通知状态
     */
    @Override
    public void test(NotificationConfig notificationConfig, Ani ani, String text, NotificationStatusEnum notificationStatusEnum) {
        List<NotificationStatusEnum> statusList = notificationConfig.getStatusList();
        Assert.isTrue(statusList.contains(NotificationStatusEnum.DOWNLOAD_END), "请设置为下载完成通知");

        OpenListConfig connection = getConnection(notificationConfig.getPluginParams());

        HttpReq.get(connection.getServer() + "/api/me")
                .header(Header.AUTHORIZATION, connection.getApiKey())
                .then(res -> {
                    HttpReq.assertStatus(res);
                    JsonObject jsonObject = GsonStatic.fromJson(res.body(), JsonObject.class);
                    int code = jsonObject.get("code").getAsInt();
                    String message = jsonObject.get("message").getAsString();
                    Assert.isTrue(code == 200, message);
                });
    }

    /**
     * 发送通知
     *
     * @param notificationConfig     通知配置
     * @param ani                    订阅
     * @param text                   通知内容
     * @param notificationStatusEnum 通知状态
     * @return 是否成功
     */
    @Override
    public Boolean send(NotificationConfig notificationConfig, Ani ani, String text, NotificationStatusEnum notificationStatusEnum) {
        if (NotificationStatusEnum.DOWNLOAD_END != notificationStatusEnum) {
            log.info("OpenListUpload 仅支持下载完成通知");
            return true;
        }

        ani = ObjectUtil.clone(ani);

        Map<String, Object> params = notificationConfig.getPluginParams();
        OpenListConfig connection = getConnection(params);
        String openListUploadPath = MapUtil.getStr(params, "openListUploadTargetPath", "/115/Media/番剧/${title}/Season ${season}");
        String openListUploadOvaPath = MapUtil.getStr(params, "openListUploadOvaTargetPath", "/115/Media/剧场版/${title}");
        boolean deleteOldEpisode = MapUtil.getBool(params, "openListUploadDeleteOldEpisode", false);
        boolean deleteLocalFile = MapUtil.getBool(params, "openListUploadDeleteLocalFile", false);
        boolean multipartUpload = MapUtil.getBool(params, "openListUploadMultipart", false);

        // 本地位置
        DownloadService downloadService = SpringUtil.getBean(DownloadService.class);
        String localPath = downloadService.getDownloadPath(ani);

        // 单番自定义上传位置优先于插件的番剧和剧场版路径模板。
        boolean ova = ani.getOva();
        String downloadPathTemplate = ova ? openListUploadOvaPath : openListUploadPath;

        Boolean customUploadEnable = ani.getCustomUploadEnable();
        if (customUploadEnable) {
            // 自定义上传位置
            downloadPathTemplate = ani.getCustomUploadPathTarget();
        }

        String target = downloadService.getDownloadPath(ani, downloadPathTemplate);
        target = ReUtil.replaceAll(target, "^[A-z]:", "");

        if (ova) {
            uploadOva(connection, localPath, target, multipartUpload);
            return true;
        }

        OpenListUtil openListUtil = OpenListUtil.getInstance(connection);
        if (deleteOldEpisode) {
            deleteOldEpisode(openListUtil, localPath, target);
        }

        upload(connection, openListUtil, localPath, target, deleteLocalFile, multipartUpload);

        return true;
    }

    /** 每条通知使用自己的 OpenList 地址和凭据。 */
    private OpenListConfig getConnection(Map<String, Object> params) {
        String host = MapUtil.getStr(params, "openListUploadHost", "http://127.0.0.1:5244");
        String apiKey = MapUtil.getStr(params, "openListUploadApiKey", "");
        return new OpenListConfig(StrUtil.removeSuffix(host.trim(), "/"), apiKey);
    }

    /** 上传 OVA 和剧场版目录下的视频与字幕。 */
    private void uploadOva(OpenListConfig connection, String localFilePath, String cloudFilePath, boolean multipartUpload) {
        List<File> files = FileUtils.listFileList(localFilePath);
        for (File file : files) {
            if (file.isDirectory()) {
                // 文件夹 跳过
                continue;
            }
            String name = file.getName();

            if (!FileUtils.isSubtitleFormat(name) && !FileUtils.isVideoFormat(name)) {
                // 非视频与字幕 跳过
                continue;
            }

            // 开始上传
            if (multipartUpload) {
                uploadFileMultipart(connection, file.getAbsolutePath(), cloudFilePath, name);
            } else {
                uploadFile(connection, file.getAbsolutePath(), cloudFilePath);
            }
        }
    }

    /** 删除云端需要被本地文件替换的旧同集文件。 */
    private void deleteOldEpisode(OpenListUtil openListUtil, String localFilePath, String cloudFilePath) {
        // 本地文件列表
        List<File> localFileList = FileUtils.listFileList(localFilePath)
                .stream()
                .filter(FileUtil::isFile)
                .toList();

        // 存储为MAP便于根据文件名寻找
        Map<String, File> localFileMap = localFileList.stream()
                .collect(Collectors.toMap(File::getName, i -> i));

        // 本地集数列表
        Set<String> localEpisodeSet = localFileList
                .stream()
                .map(File::getName)
                .filter(name -> FileUtils.isVideoFormat(name) || FileUtils.isSubtitleFormat(name))
                .filter(name -> ReUtil.contains(StringEnum.SEASON_REG, name))
                .map(name -> ReUtil.get(StringEnum.SEASON_REG, name, 0))
                .map(String::toUpperCase)
                .collect(Collectors.toSet());

        List<OpenListFileInfo> fileInfos = openListUtil.fsList(cloudFilePath, true);
        for (OpenListFileInfo fileInfo : fileInfos) {
            String name = fileInfo.getName();
            if (!FileUtils.isVideoFormat(name) && !FileUtils.isSubtitleFormat(name)) {
                // 非视频与字幕文件
                continue;
            }
            if (!ReUtil.contains(StringEnum.SEASON_REG, name)) {
                // 确保命名
                continue;
            }

            if (localFileMap.containsKey(name)) {
                long cloudFileLength = fileInfo.getSize();
                long localFileLength = localFileMap.get(name).length();
                if (cloudFileLength == localFileLength) {
                    // 文件名与大小一致 跳过删除
                    continue;
                }
            }

            String episode = ReUtil.get(StringEnum.SEASON_REG, name, 0);
            episode = episode.toUpperCase();
            if (!localEpisodeSet.contains(episode)) {
                // 新位置没有旧的同集文件 不需要删除
                continue;
            }

            log.info("因洗版需要删除: {}", name);

            // 删除 洗版
            openListUtil.fsRemove(cloudFilePath, List.of(name));
        }
    }

    /** 上传番剧视频与字幕，配置允许时在上传成功后清理源文件。 */
    private void upload(OpenListConfig connection, OpenListUtil openListUtil,
                        String localFilePath, String cloudFilePath, boolean deleteLocalFile, boolean multipartUpload) {
        // 云端文件列表 存储为MAP便于根据文件名寻找
        Map<String, OpenListFileInfo> cloudFileMap = openListUtil.fsList(cloudFilePath, true)
                .stream()
                .collect(Collectors.toMap(OpenListFileInfo::getName, i -> i));

        for (File file : FileUtils.listFileList(localFilePath)) {
            if (file.isDirectory()) {
                // 过滤掉文件夹
                continue;
            }

            String name = file.getName();
            if (!FileUtils.isVideoFormat(name) && !FileUtils.isSubtitleFormat(name)) {
                // 非视频与字幕文件
                continue;
            }
            if (!ReUtil.contains(StringEnum.SEASON_REG, name)) {
                // 确保命名
                continue;
            }

            if (cloudFileMap.containsKey(name)) {
                long localFileLength = file.length();
                long cloudFileLength = cloudFileMap.get(name)
                        .getSize();
                if (localFileLength == cloudFileLength) {
                    // 文件名与大小一致 跳过上传
                    continue;
                }
            }

            log.info("文件上传: {} => {}", file, cloudFilePath);

            if (multipartUpload) {
                uploadFileMultipart(connection, file.getAbsolutePath(), cloudFilePath, name);
            } else {
                uploadFile(connection, file.getAbsolutePath(), cloudFilePath);
            }

            if (deleteLocalFile) {
                log.info("删除本地文件 {}", file);
                FileUtil.del(file);
            }
        }
    }

    /**
     * 上传文件
     *
     * @param connection    OpenList 地址和凭据
     * @param localFilePath 本地文件位置
     * @param cloudFilePath 云端文件位置
     */
    private void uploadFile(OpenListConfig connection, String localFilePath, String cloudFilePath) {
        Assert.isTrue(FileUtil.exist(localFilePath), "文件不存在 {}", localFilePath);

        if (FileUtil.isDirectory(localFilePath)) {
            List<File> files = FileUtils.listFileList(localFilePath);
            for (File file : files) {
                uploadFile(connection, file.getAbsolutePath(), cloudFilePath);
            }
            return;
        }

        String url = connection.getServer() + "/api/fs/put";
        String filename = FileUtil.getName(localFilePath);

        HttpReq
                .put(url)
                .setConfig(new HttpConfig().setBlockSize(8192))
                .timeout(1000 * 60 * 2)
                .header(Header.AUTHORIZATION, connection.getApiKey())
                .header("As-Task", "false")
                .header("File-Path", URLUtil.encode(cloudFilePath + "/" + filename))
                .contentType("application/octet-stream")
                .body(ResourceUtil.getResourceObj(localFilePath))
                .then(res -> {
                    Assert.isTrue(res.isOk(), "上传失败 {} 状态码:{}", localFilePath, res.getStatus());
                    JsonObject jsonObject = GsonStatic.fromJson(res.body(), JsonObject.class);
                    int code = jsonObject.get("code").getAsInt();
                    log.info(jsonObject.toString());
                    Assert.isTrue(code == 200, "上传失败 {} 状态码:{}", localFilePath, code);

                    log.info("OpenList 上传完成 {}", filename);
                });
    }

    /**
     * 分片上传文件
     *
     * @param connection    OpenList 地址和凭据
     * @param localFilePath 本地文件位置
     * @param cloudFilePath 云端文件位置
     * @param filename      文件名
     */
    private void uploadFileMultipart(OpenListConfig connection, String localFilePath, String cloudFilePath, String filename) {
        long fileSize = new File(localFilePath).length();

        // 初始化分片信息
        JsonObject initData = HttpReq
                .post(connection.getServer() + "/api/fs/multipart/init")
                .timeout(1000 * 60)
                .header(Header.AUTHORIZATION, connection.getApiKey())
                .header("File-Path", URLUtil.encode(cloudFilePath + "/" + filename))
                .header("X-File-Size", String.valueOf(fileSize))
                .thenFunction(res -> {
                    Assert.isTrue(res.isOk(), "上传失败 {} 状态码:{}", localFilePath, res.getStatus());
                    JsonObject jsonObject = GsonStatic.fromJson(res.body(), JsonObject.class);
                    int code = jsonObject.get("code").getAsInt();
                    Assert.isTrue(code == 200, "上传失败 {} 状态码:{}", localFilePath, code);
                    return jsonObject.getAsJsonObject("data");
                });

        String uploadId = initData.get("upload_id").getAsString();
        long chunkSize = initData.get("chunk_size").getAsLong();
        int totalChunks = initData.get("total_chunks").getAsInt();

        // 分片上传附件
        try (RandomAccessFile file = new RandomAccessFile(localFilePath, "r")) {
            for (int i = 0; i < totalChunks; i++) {
                byte[] bytes = new byte[(int) Math.min(chunkSize, fileSize - (long) i * chunkSize)];
                file.seek((long) i * chunkSize);
                file.readFully(bytes);

                HttpReq
                        .put(connection.getServer() + "/api/fs/multipart/chunk")
                        .timeout(1000 * 60 * 2)
                        .header(Header.AUTHORIZATION, connection.getApiKey())
                        .header("X-Upload-Id", uploadId)
                        .header("X-Chunk-Index", String.valueOf(i))
                        .body(bytes)
                        .then(res -> {
                            Assert.isTrue(res.isOk(), "上传失败 {} 状态码:{}", localFilePath, res.getStatus());
                            JsonObject jsonObject = GsonStatic.fromJson(res.body(), JsonObject.class);
                            int code = jsonObject.get("code").getAsInt();
                            Assert.isTrue(code == 200, "上传失败 {} 状态码:{}", localFilePath, code);
                        });
            }
        } catch (IOException e) {
            throw new RuntimeException(e);
        }

        // 发送分片完成请求
        HttpReq
                .post(connection.getServer() + "/api/fs/multipart/complete")
                .timeout(1000 * 60 * 10)
                .header(Header.AUTHORIZATION, connection.getApiKey())
                .header("X-Upload-Id", uploadId)
                .then(res -> {
                    Assert.isTrue(res.isOk(), "上传失败 {} 状态码:{}", localFilePath, res.getStatus());
                    JsonObject jsonObject = GsonStatic.fromJson(res.body(), JsonObject.class);
                    int code = jsonObject.get("code").getAsInt();
                    log.info(jsonObject.toString());
                    Assert.isTrue(code == 200, "上传失败 {} 状态码:{}", localFilePath, code);

                    log.info("OpenList 上传完成 {}", filename);
                });
    }
}
