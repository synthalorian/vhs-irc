import { RequestHandler, ErrorRequestHandler } from 'express';
import multer from 'multer';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { extname } from 'path';
import { UploadRepository } from './db/uploads';
import { IrcMessage } from './irc/types';

export function createUploadMiddleware(uploadDir: string): multer.Multer {
  mkdirSync(uploadDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
    },
  });

  return multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024 },
  });
}

async function removeFileSafely(path?: string): Promise<void> {
  if (!path) return;
  try {
    await unlink(path);
  } catch {
    // File already removed
  }
}

export function createUploadHandler(deps: {
  uploadRepo: UploadRepository;
  broadcast: (msg: IrcMessage) => void;
}): RequestHandler {
  return async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No file provided' });
        return;
      }

      const { originalname, mimetype, size, filename } = req.file;
      const uploadedBy = req.body.nick || 'anonymous';
      const channel = req.body.channel || null;

      const uploadRecord = await deps.uploadRepo.create({
        filename,
        originalName: originalname,
        mimeType: mimetype,
        size,
        uploadedBy,
        channel,
      });

      const fileUrl = `/uploads/${filename}`;

      try {
        deps.broadcast({
          command: 'FILE_SHARE',
          params: [
            uploadedBy,
            channel || '',
            originalname,
            fileUrl,
            mimetype,
            String(size),
          ],
        });
      } catch (err) {
        console.error('Upload broadcast error:', err);
      }

      res.json({
        success: true,
        id: uploadRecord.id,
        filename: originalname,
        url: fileUrl,
        mimeType: mimetype,
        size,
      });
    } catch (err) {
      console.error('Upload error:', err);
      await removeFileSafely(req.file?.path);
      res.status(500).json({ error: 'Upload failed' });
    }
  };
}

export const handleUploadError: ErrorRequestHandler = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    void removeFileSafely(req.file?.path);
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    res.status(status).json({ error: err.message });
    return;
  }
  next(err);
};
