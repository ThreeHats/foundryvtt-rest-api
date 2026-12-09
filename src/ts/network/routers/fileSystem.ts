import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, assertUserCan } from "../../utils/permissions";
import {
  UploadTarget,
  abortChunkedUpload,
  assertChunkedStartFields,
  openChunkedUpload,
  receiveChunk,
} from "../../utils/chunkedUpload";

function getFilePicker(): any {
  return (foundry as any).applications?.apps?.FilePicker?.implementation  // v13
    ?? (FilePicker as any);                                               // v12
}

/**
 * `download-file` serves what Foundry serves: the counterpart of `file-system`
 * and `upload-file`. The fetch runs in the browser of the GM, on the network of
 * the GM, with the Foundry session cookies of the GM. Any other host makes this
 * endpoint a request-forgery proxy into that network. Two origins pass: the
 * Foundry server, and the S3 endpoint it configures (`FilePicker.matchS3URL`,
 * v12-v14).
 */
function resolveDownloadUrl(path: string): URL {
  const hasScheme = /^[a-z][a-z0-9+.\-]*:/i.test(path);
  let target: URL;
  try {
    // getRoute strips leading slashes, so "//host/x" stays on this origin.
    target = hasScheme ? new URL(path) : new URL(foundry.utils.getRoute(path), window.location.href);
  } catch {
    throw new Error(`Invalid download path: '${path}'`);
  }

  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`Refused download scheme '${target.protocol}': use http or https`);
  }
  if (target.origin === window.location.origin) {
    assertSameOriginDownload(target);
    return target;
  }

  let isS3 = false;
  try {
    isS3 = !!getFilePicker().matchS3URL?.(target.href);
  } catch {
    // Foundry has no S3 endpoint.
  }
  if (isS3) return target;

  throw new Error(
    `Refused to download from '${target.host}'. This endpoint serves the Foundry server and its configured S3 endpoint only`
  );
}

/** The file names of a LevelDB database: the world database and each compendium pack. */
const LEVELDB_FILE = /^(\d+\.(ldb|log)|MANIFEST-\d+|CURRENT|LOCK|LOG|LOG\.old)$/i;

/**
 * The GM session can read every file that Foundry serves, thus the path of a
 * same-origin target must name a file of this world or of a shared folder. The
 * module refuses the world folder of another world, the database folder of this
 * world, a LevelDB file in any folder (world, system and module compendium
 * packs), and a path with no file extension (a Foundry view such as `/game`,
 * `/setup` or `/api/...`). A Windows host removes the dots and spaces at the end
 * of each path segment, thus the checks compare the segments without them. A
 * Windows host also reads `name::$DATA` as the file `name`, thus a segment
 * cannot hold a colon.
 */
function assertSameOriginDownload(target: URL): void {
  const refuse = (reason: string): never => {
    throw new Error(`Refused to download '${target.pathname}': ${reason}`);
  };

  let pathname = target.pathname;
  const base = foundry.utils.getRoute("");
  if (base !== "/" && pathname.toLowerCase().startsWith(base.toLowerCase())) {
    pathname = pathname.slice(base.length);
  }

  let segments: string[];
  try {
    segments = decodeURIComponent(pathname).split(/[\\/]/);
  } catch {
    return refuse("the path has an encoding that is not valid");
  }

  const raw = segments.filter(seg => seg.length > 0);
  if (raw.some(seg => seg.includes(":"))) {
    refuse("a path segment cannot hold a colon");
  }
  const parts = raw.map(seg => seg.replace(/[. ]+$/, ""));
  if (raw.some(seg => seg === "." || seg === "..") || parts.some(seg => seg.length === 0)) {
    refuse("a path segment cannot be only dots and spaces");
  }

  const last = segments[segments.length - 1].replace(/[. ]+$/, "");
  if (!/^.+\.[^.]+$/.test(last)) {
    refuse("the path does not name a file with an extension");
  }

  if (parts[0]?.toLowerCase() === "worlds") {
    const worldId = String((game as any).world?.id ?? "").toLowerCase();
    if (!worldId || parts[1]?.toLowerCase() !== worldId) {
      refuse("this endpoint does not read the files of another world");
    }
    if (parts[2]?.toLowerCase() === "data") {
      refuse("this endpoint does not read the world database");
    }
  }
  if (LEVELDB_FILE.test(last)) {
    refuse("this endpoint does not read a database file");
  }
}

/** Foundry storage sources. The server can list more in `game.data.files.storages`. */
const CORE_UPLOAD_SOURCES = ["data", "s3"];

/** The core client folder of the Foundry install. The server lists it as a storage. */
const NO_UPLOAD_SOURCES = new Set(["public"]);

/** Directories that hold code which Foundry runs. */
const PROTECTED_ROOTS = new Set(["modules", "systems"]);

/** The database and the compendium packs of a world. */
const PROTECTED_WORLD_DIRS = new Set(["data", "packs"]);

const UNSAFE_CHARS = /[\\\u0000-\u001f\u007f]/;

function assertUploadSource(source: string): void {
  const storages: string[] = (game as any)?.data?.files?.storages ?? [];
  const allowed = new Set<string>([...CORE_UPLOAD_SOURCES, ...storages].filter(name => !NO_UPLOAD_SOURCES.has(name)));
  if (!allowed.has(source)) {
    throw new Error(`Refused the upload source '${source}'. Permitted sources: ${[...allowed].join(", ")}`);
  }
}

/**
 * The module hands the path to the Foundry server, thus the module must refuse a
 * path that leaves the source root or writes over code. A bad path is refused,
 * never repaired. A Windows host removes the dots and spaces at the end of each
 * path segment, thus the checks compare the segments without them. A Windows
 * host also reads `name::$DATA` as the file `name`, thus a segment or a file
 * name cannot hold a colon.
 */
function validateUploadTarget(path: unknown, filename: unknown): string {
  if (typeof path !== "string" || typeof filename !== "string") {
    throw new Error("'path' and 'filename' must be strings");
  }
  if (!filename || filename.includes("/") || filename.includes(":") || UNSAFE_CHARS.test(filename)
    || filename.replace(/[. ]+$/, "").length === 0) {
    throw new Error(`Refused the file name '${filename}'. A file name cannot be empty or only dots and spaces, and cannot hold a path separator, a colon or a control character`);
  }

  const segments = path.split("/").filter(seg => seg.length > 0);
  for (const segment of segments) {
    if (segment.includes(":") || UNSAFE_CHARS.test(segment) || segment.replace(/[. ]+$/, "").length === 0) {
      throw new Error(`Refused the upload path '${path}'. A path segment cannot be only dots and spaces, and cannot hold a colon, a backslash or a control character`);
    }
  }
  const [root, world, sub] = segments.map(seg => seg.replace(/[. ]+$/, "").toLowerCase());
  if (PROTECTED_ROOTS.has(root)) {
    throw new Error(`Refused the upload path '${path}'. This endpoint does not write into ${[...PROTECTED_ROOTS].join(", ")}`);
  }
  if (root === "worlds") {
    // The world root holds world.json, thus only a subfolder is permitted.
    const worldId = String((game as any).world?.id ?? "").toLowerCase();
    if (!worldId || world !== worldId || !sub) {
      throw new Error(`Refused the upload path '${path}'. In worlds, this endpoint does not write into a folder other than a subfolder of the current world`);
    }
    if (PROTECTED_WORLD_DIRS.has(sub)) {
      throw new Error(`Refused the upload path '${path}'. This endpoint does not write into the ${[...PROTECTED_WORLD_DIRS].join(" or ")} folder of a world`);
    }
  }

  return segments.join("/");
}

const BYTES_PER_MB = 1024 * 1024;

/**
 * The time that the Foundry POST of an upload can take before the module stops
 * it: 10 s, plus 1 s for each MB, to a maximum of 600 s. The relay waits longer
 * for the same file, thus the module sends its result first.
 */
export function uploadTimeoutMs(bytes: number): number {
  const seconds = 10 + Math.ceil(Math.max(0, bytes) / BYTES_PER_MB);
  return Math.min(seconds, 600) * 1000;
}

export const router = new Router("fileSystemRouter");

router.addRoute({
  actionType: "file-system",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received get file system request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "file-system-result");
      if (shouldReturn) return;

      if (user) {
        assertUserCan(user, "FILES_BROWSE", "browse the file system");
      }

      const path = data.path || "";
      const source = data.source || "data";
      const recursive = !!data.recursive;

      const result = await getFilePicker().browse(source, path);

      const dirs = Array.isArray(result.dirs) ? result.dirs.map((dir: string) => ({
        name: dir.split('/').pop() || dir,
        path: dir,
        type: 'directory'
      })) : [];

      const files = Array.isArray(result.files) ? result.files.map((file: string) => ({
        name: file.split('/').pop() || file,
        path: file,
        type: 'file'
      })) : [];

      let subdirs: Array<{name: string, path: string, type: string}> = [];
      if (recursive && dirs.length > 0) {
        for (const dir of dirs) {
          try {
            const subResult = await getFilePicker().browse(source, dir.path);

            const subDirs = Array.isArray(subResult.dirs) ? subResult.dirs.map((subdir: string) => ({
              name: subdir.split('/').pop() || subdir,
              path: subdir,
              type: 'directory'
            })) : [];

            const subFiles = Array.isArray(subResult.files) ? subResult.files.map((file: string) => ({
              name: file.split('/').pop() || file,
              path: file,
              type: 'file'
            })) : [];

            subdirs = subdirs.concat(subDirs, subFiles);

            if (recursive === true && subDirs.length > 0 && dir.path.split('/').length < 3) {
              for (const subDir of subDirs) {
                try {
                  const deepResult = await getFilePicker().browse(source, subDir.path);

                  const deepDirs = Array.isArray(deepResult.dirs) ? deepResult.dirs.map((deepdir: string) => ({
                    name: deepdir.split('/').pop() || deepdir,
                    path: deepdir,
                    type: 'directory'
                  })) : [];

                  const deepFiles = Array.isArray(deepResult.files) ? deepResult.files.map((file: string) => ({
                    name: file.split('/').pop() || file,
                    path: file,
                    type: 'file'
                  })) : [];

                  subdirs = subdirs.concat(deepDirs, deepFiles);
                } catch (deepError) {
                  ModuleLogger.error(`Error processing deep subdirectory ${subDir.path}:`, deepError);
                }
              }
            }
          } catch (error) {
            ModuleLogger.error(`Error processing subdirectory ${dir.path}:`, error);
          }
        }
      }

      const results = [...dirs, ...files];
      if (recursive) {
        results.push(...subdirs);
      }

      socketManager?.send({
        type: "file-system-result",
        requestId: data.requestId,
        success: true,
        path,
        source,
        results,
        recursive
      });
    } catch (error) {
      ModuleLogger.error(`Error getting file system:`, error);
      socketManager?.send({
        type: "file-system-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message
      });
    }
  }
});

/**
 * The part of an upload after the file exists: the directories, the exists
 * check, and the Foundry POST under its abort timer. Both the one-message path
 * and the chunked path end here.
 */
async function storeUpload(target: UploadTarget, file: File, socketManager: any, requestId: string): Promise<void> {
  const { uploadSource, targetPath, filename, overwrite, skipIfExists } = target;

  if (targetPath) {
    try {
      const directories = targetPath.split('/');
      let currentPath = '';

      for (const directory of directories) {
        currentPath = currentPath ? `${currentPath}/${directory}` : directory;
        try {
          ModuleLogger.info(`Creating directory: ${currentPath}`);
          await getFilePicker().createDirectory(uploadSource, currentPath);
          ModuleLogger.info(`Directory ready: ${currentPath}`);
        } catch (createDirError) {
          const errorMessage = (createDirError as any).message || String(createDirError);
          if (!errorMessage.includes("already exists")) {
            ModuleLogger.error(`Error creating directory ${currentPath}:`, createDirError);
            throw new Error(`Could not create directory '${currentPath}': ${errorMessage}`);
          }
        }
      }
    } catch (createDirError) {
      ModuleLogger.error(`Error creating directories for path '${targetPath}':`, createDirError);
      throw new Error(`Could not create directory structure: ${(createDirError as Error).message}`);
    }
  }

  // Probe the parent directory: browse() is a directory operation, and some
  // Foundry builds resolve a file path to its parent instead of throwing.
  const filePath = targetPath ? `${targetPath}/${filename}` : filename;
  let fileExists = false;
  try {
    ModuleLogger.info(`Checking if file already exists: ${filePath}`);
    const parentListing = await getFilePicker().browse(uploadSource, targetPath);
    const files: string[] = Array.isArray(parentListing?.files) ? parentListing.files : [];
    fileExists = files.some((f: string) => {
      const base = f.split("?")[0].split("/").pop() || "";
      if (base === filename) return true;
      // One listed name with a bad percent sequence must not stop the probe.
      try {
        return decodeURIComponent(base) === filename;
      } catch {
        return false;
      }
    });
  } catch (e) {
    // An unreadable parent directory means no file to protect.
  }

  if (fileExists && !overwrite) {
    throw new Error("File already exists. Set overwrite to true to replace it.");
  }

  // skipIfExists: presence is all the caller wants, so do not re-upload.
  if (fileExists && skipIfExists) {
    ModuleLogger.info(`File already exists, skipping upload: ${filePath}`);
    socketManager?.send({
      type: "upload-file-result",
      requestId,
      success: true,
      path: filePath,
    });
    return;
  }

  // A direct fetch. The AbortController guards against a stall in Foundry's
  // server-side /upload endpoint.
  const formData = new FormData();
  formData.append("source", uploadSource);
  formData.append("target", targetPath);
  formData.append("upload", file);

  ModuleLogger.info(`Uploading file via fetch to: ${foundry.utils.getRoute("upload")}`);
  const abortController = new AbortController();
  const abortAfterMs = uploadTimeoutMs(file.size);
  const abortTimeout = setTimeout(() => {
    ModuleLogger.warn(`Upload fetch timed out after ${abortAfterMs / 1000}s — aborting`);
    abortController.abort(new Error(`Foundry did not complete the upload in ${abortAfterMs / 1000} s`));
  }, abortAfterMs);

  let uploadResponse: Response;
  try {
    uploadResponse = await fetch(foundry.utils.getRoute("upload"), {
      method: "POST",
      body: formData,
      signal: abortController.signal,
    });
  } finally {
    clearTimeout(abortTimeout);
  }

  ModuleLogger.info(`Upload response: ${uploadResponse.status}`);

  if (!uploadResponse.ok) {
    const errorBody = await uploadResponse.text();
    throw new Error(`Upload failed (${uploadResponse.status}): ${errorBody}`);
  }

  // Foundry sends a refusal with status 200 and an `error` field.
  const result = await uploadResponse.json();
  if (result?.error) {
    throw new Error(`Upload failed: ${result.error}`);
  }
  if (!result?.path) {
    throw new Error("Upload failed: Foundry did not report the path of the file");
  }
  const uploadedPath = result.path;

  ModuleLogger.info(`File uploaded: ${uploadedPath}`);

  socketManager?.send({
    type: "upload-file-result",
    requestId,
    success: true,
    path: uploadedPath
  });
}

function sendUploadFailure(socketManager: any, requestId: string, error: unknown): void {
  ModuleLogger.warn(`Upload file failed:`, error);
  socketManager?.send({
    type: "upload-file-result",
    requestId,
    success: false,
    error: (error as Error).message
  });
}

router.addRoute({
  actionType: "upload-file",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    const { path, filename, source, fileData, mimeType, binaryData, overwrite, skipIfExists, transfer, size } = data;
    ModuleLogger.info(`Received upload file request: path=${path} filename=${filename}${transfer === "chunked" ? ` size=${size}` : ""}`);

    try {
      const { user: uploadUser, shouldReturn: uploadShouldReturn } = resolveRequestUser(data, socketManager, "upload-file-result");
      if (uploadShouldReturn) return;

      if (uploadUser) {
        assertUserCan(uploadUser, "FILES_UPLOAD", "upload files");
      }

      if (!path || !filename) {
        throw new Error("Missing required parameters (path, filename)");
      }

      const uploadSource = source === undefined || source === null || source === "" ? "data" : source;
      if (typeof uploadSource !== "string") {
        throw new Error("'source' must be a string");
      }
      assertUploadSource(uploadSource);
      // Validated form of `path`, used from here on.
      const targetPath = validateUploadTarget(path, filename);
      const fileType = mimeType || 'application/octet-stream';
      const target: UploadTarget = {
        uploadSource,
        targetPath,
        filename,
        mimeType: fileType,
        overwrite: !!overwrite,
        skipIfExists: !!skipIfExists,
      };

      // The entry must open before this handler awaits anything: the first
      // chunk can be the next message.
      if (transfer === "chunked") {
        assertChunkedStartFields(data);
        openChunkedUpload({ ...target, uploadId: data.uploadId, size, chunkCount: data.chunkCount, chunkBytes: data.chunkBytes }, socketManager);
        return;
      }

      let file;

      if (binaryData) {
        if (!Array.isArray(binaryData) || binaryData.length === 0) {
          throw new Error("Invalid binary data: 'binaryData' must be a non-empty array");
        }
        const bytes = new Uint8Array(binaryData);
        const blob = new Blob([bytes], { type: fileType });
        file = new File([blob], filename, { type: fileType });
        ModuleLogger.info(`Created file from binary data: ${bytes.length} bytes`);
      } else if (fileData) {
        if (!fileData.includes(',') || !fileData.startsWith('data:')) {
          throw new Error("Invalid file data format: 'fileData' must be a data URL with base64 content");
        }

        // The data is base64 with or without the marker. fetch reads it as
        // text when the marker is absent.
        const comma = fileData.indexOf(',');
        const header = fileData.slice(0, comma);
        const dataUrl = /;base64$/i.test(header) ? fileData : `${header};base64${fileData.slice(comma)}`;

        let blob: Blob;
        try {
          blob = await (await fetch(dataUrl)).blob();
        } catch (error) {
          throw new Error(`Invalid base64 data: ${(error as Error).message}`);
        }

        if (blob.size === 0) {
          throw new Error("Decoded file data is empty");
        }

        file = new File([blob], filename, { type: fileType });
        ModuleLogger.info(`Created file from base64 data: ${blob.size} bytes`);
      } else {
        throw new Error("Missing file data (either binaryData or fileData is required)");
      }

      await storeUpload(target, file, socketManager, data.requestId);
    } catch (error) {
      sendUploadFailure(socketManager, data.requestId, error);
    }
  }
});

router.addRoute({
  actionType: "upload-file-chunk",
  handler: (data, context) => {
    const outcome = receiveChunk(data);
    if (outcome.status !== "complete") return;

    const { target, blob, uploadId } = outcome;
    const socketManager = context?.socketManager;
    const file = new File([blob], target.filename, { type: target.mimeType });
    ModuleLogger.info(`Joined chunked upload ${uploadId}: ${file.size} bytes`);
    storeUpload(target, file, socketManager, uploadId)
      .catch(error => sendUploadFailure(socketManager, uploadId, error));
  }
});

router.addRoute({
  actionType: "upload-file-abort",
  handler: (data) => {
    abortChunkedUpload(data?.uploadId);
  }
});

router.addRoute({
  actionType: "download-file",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received download file request:`, data);

    try {
      const { user: downloadUser, shouldReturn: downloadShouldReturn } = resolveRequestUser(data, socketManager, "download-file-result");
      if (downloadShouldReturn) return;

      if (downloadUser) {
        assertUserCan(downloadUser, "FILES_BROWSE", "download files");
      }

      const { path } = data;

      if (!path || typeof path !== "string") {
        throw new Error("Missing required parameter (path)");
      }

      const target = resolveDownloadUrl(path);
      const response = await fetch(target.href);
      // A redirect can leave the checked URL, thus the final URL gets the same rules.
      if (response.redirected) {
        resolveDownloadUrl(response.url);
      }

      if (!response.ok) {
        throw new Error(`Could not download the file: ${response.status} ${response.statusText}`);
      }

      const blob = await response.blob();
      const reader = new FileReader();
      const fileData = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });

      socketManager?.send({
        type: "download-file-result",
        requestId: data.requestId,
        success: true,
        path,
        fileData,
        filename: path.split('/').pop() || 'file',
        mimeType: blob.type
      });
    } catch (error) {
      ModuleLogger.error(`Error downloading file:`, error);
      socketManager?.send({
        type: "download-file-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message
      });
    }
  }
});
