// FILE: attachment-handler.js
// Purpose: Stages uploaded phone files onto the Mac so turns can reference a real local path.
// Layer: Bridge handler
// Exports: handleAttachmentRequest
// Depends on: fs, os, path, crypto

const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

function handleAttachmentRequest(rawMessage, sendResponse) {
  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return false;
  }

  const method = typeof parsed?.method === "string" ? parsed.method.trim() : "";
  if (method !== "attachment/upload") {
    return false;
  }

  const id = parsed.id;
  const params = parsed.params || {};

  handleAttachmentUpload(params)
    .then((result) => {
      sendResponse(JSON.stringify({ id, result }));
    })
    .catch((err) => {
      const errorCode = err.errorCode || "attachment_error";
      const message = err.userMessage || err.message || "Unknown attachment error";
      sendResponse(
        JSON.stringify({
          id,
          error: {
            code: -32000,
            message,
            data: { errorCode },
          },
        })
      );
    });

  return true;
}

async function handleAttachmentUpload(params) {
  const rawFileName = firstNonEmptyString([params.fileName, params.filename]) || "attachment";
  const fileName = sanitizeFileName(rawFileName);
  const mimeType = firstNonEmptyString([params.mimeType, params.mime_type]) || "application/octet-stream";
  const dataBase64 = firstNonEmptyString([params.dataBase64, params.data_base64]);

  if (!dataBase64) {
    throw attachmentError("missing_file_data", "The upload is missing file bytes.");
  }

  let fileBytes;
  try {
    fileBytes = Buffer.from(dataBase64, "base64");
  } catch {
    throw attachmentError("invalid_file_data", "The uploaded file bytes could not be decoded.");
  }

  const destinationDirectory = await resolveAttachmentDirectory(params);
  await fs.promises.mkdir(destinationDirectory, { recursive: true });

  const destinationPath = path.join(destinationDirectory, fileName);
  await fs.promises.writeFile(destinationPath, fileBytes);

  return {
    path: destinationPath,
    fileName,
    mimeType,
    sizeBytes: fileBytes.length,
  };
}

async function resolveAttachmentDirectory(params) {
  const workspaceRoot = firstNonEmptyString([params.workspaceRoot, params.workspace_root]);
  const uploadID = randomUUID();

  if (workspaceRoot && isExistingDirectory(workspaceRoot)) {
    const gitMetadataDirectory = path.join(workspaceRoot, ".git");
    if (isExistingDirectory(gitMetadataDirectory)) {
      return path.join(gitMetadataDirectory, "claudio-uploads", uploadID);
    }

    return path.join(workspaceRoot, ".claudio-uploads", uploadID);
  }

  return path.join(os.tmpdir(), "claudio-uploads", uploadID);
}

function sanitizeFileName(rawFileName) {
  const baseName = path.basename(rawFileName).trim();
  const safeName = baseName.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_");
  return safeName || "attachment";
}

function firstNonEmptyString(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }

    const trimmed = candidate.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return null;
}

function isExistingDirectory(candidatePath) {
  try {
    return fs.statSync(candidatePath).isDirectory();
  } catch {
    return false;
  }
}

function attachmentError(errorCode, userMessage) {
  const error = new Error(userMessage);
  error.errorCode = errorCode;
  error.userMessage = userMessage;
  return error;
}

module.exports = {
  handleAttachmentRequest,
};
