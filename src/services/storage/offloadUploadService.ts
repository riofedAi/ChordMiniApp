/**
 * Temporary audio offload service (Cloudflare R2 primary, Firebase compatible).
 *
 * Handles large-file offloading to Firebase Storage so requests avoid the
 * serverless multipart body limit.
 */

import { createSafeTimeoutSignal } from '@/utils/environmentUtils';
import { isLocalBackend } from '@/utils/backendConfig';
import { getAppCheckTokenForApi } from '@/config/firebase';

export interface OffloadUploadResult {
  success: boolean;
  data?: unknown;
  error?: string;
  offloadUrl?: string;
  processingTime?: number;
}

class OffloadUploadService {
  private readonly MAX_OFFLOAD_BYTES = 50 * 1024 * 1024;

  /**
   * Check if we are running in localhost development mode.
   */
  private isLocalhostDevelopment(): boolean {
    return isLocalBackend();
  }

  /**
   * Client upload SDK path is browser-only.
   */
  private isServerSide(): boolean {
    return typeof window === 'undefined';
  }

  /**
   * Production should always offload in browser contexts.
   * Local development stays on direct multipart uploads.
   *
   * Offload uploads go to Cloudflare R2 through the signed-URL API and do not
   * depend on the Firebase Storage configuration, which remains the
   * compatibility provider for previously uploaded files only.
   */
  shouldUseOffloadUpload(fileSize?: number): boolean {
    if (this.isLocalhostDevelopment()) {
      return false;
    }

    // Client-upload SDKs are browser-only; server-side should keep direct flow.
    if (this.isServerSide()) {
      console.debug('Skipping offload upload in server-side context (Docker/API routes)');
      return false;
    }

    if (typeof fileSize === 'number') {
      console.debug(`Offload upload selected for ${this.getFileSizeString(fileSize)} file (R2 provider)`);
    }

    return true;
  }

  /**
   * Check whether the offload upload path is available.
   */
  isOffloadUploadAvailable(): boolean {
    return !this.isServerSide();
  }

  /**
   * Get human-readable file size.
   */
  getFileSizeString(bytes: number): string {
    const mb = bytes / 1024 / 1024;
    return `${mb.toFixed(2)}MB`;
  }

  private async postOffloadProcessing(endpoint: string, formData: FormData): Promise<unknown> {
    // Fetch App Check token for request attestation
    const appCheckToken = typeof window !== 'undefined'
      ? await getAppCheckTokenForApi()
      : null;

    const headers: HeadersInit = {};
    if (appCheckToken) {
      headers['X-Firebase-AppCheck'] = appCheckToken;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      body: formData,
      headers,
      signal: createSafeTimeoutSignal(800000), // 13+ minutes
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(errorData.error || errorData.details || `Backend processing failed: ${response.status}`);
    }

    return response.json();
  }

  /**
   * Delete an offload URL via the delete endpoint.
   */
  async deleteOffload(offloadUrl: string): Promise<void> {
    if (!offloadUrl) return;

    try {
      // Fetch App Check token for request attestation
      const appCheckToken = typeof window !== 'undefined'
        ? await getAppCheckTokenForApi()
        : null;

      const headers: HeadersInit = { 'Content-Type': 'application/json' };
      if (appCheckToken) {
        headers['X-Firebase-AppCheck'] = appCheckToken;
      }

      const response = await fetch('/api/offload/delete', {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: offloadUrl }),
        keepalive: true,
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        console.warn('⚠️ Offload deletion returned non-OK status (non-critical):', response.status, payload);
      }
    } catch (error) {
      console.warn('⚠️ Offload deletion request failed (non-critical):', error);
    }
  }

  /**
   * Upload directly from the browser to private Cloudflare R2.
   * The signed GET URL is passed to the existing Python Firebase-named
   * endpoints through the legacy firebase_url form field.
   */
  async uploadToOffload(audioFile: File): Promise<string> {
    if (audioFile.size <= 0 || audioFile.size > this.MAX_OFFLOAD_BYTES) {
      throw new Error(`Maximum audio file size is 50 MB (received ${this.getFileSizeString(audioFile.size)}).`);
    }

    const contentType = audioFile.type || 'audio/mpeg';
    const appCheckToken = await getAppCheckTokenForApi();
    const headers: HeadersInit = { 'Content-Type': 'application/json' };
    if (appCheckToken) headers['X-Firebase-AppCheck'] = appCheckToken;

    const prepareResponse = await fetch('/api/storage/r2-upload-url', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sizeBytes: audioFile.size,
        contentType,
        filename: audioFile.name,
      }),
    });

    const prepared = await prepareResponse.json().catch(() => ({}));
    if (!prepareResponse.ok || !prepared.uploadUrl || !prepared.offloadUrl) {
      throw new Error(prepared.error || `Could not prepare R2 upload (${prepareResponse.status}).`);
    }

    const uploadResponse = await fetch(prepared.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: audioFile,
    });

    if (!uploadResponse.ok) {
      throw new Error(`R2 upload failed: ${uploadResponse.status} ${uploadResponse.statusText}`);
    }

    return prepared.offloadUrl as string;
  }

  async detectBeatsFromOffloadUrl(
    offloadUrl: string,
    detector: 'auto' | 'madmom' | 'beat-transformer' = 'beat-transformer',
    options: { deleteAfterProcessing?: boolean; audioDuration?: number } = {},
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      const formData = new FormData();
      formData.append('offload_url', offloadUrl);
      formData.append('detector', detector);
      formData.append('delete_offload', options.deleteAfterProcessing === false ? '0' : '1');
      if (typeof options.audioDuration === 'number' && Number.isFinite(options.audioDuration) && options.audioDuration > 0) {
        formData.append('audio_duration', `${options.audioDuration}`);
      }

      if (detector === 'beat-transformer') {
        formData.append('force', 'true');
      }

      const result = await this.postOffloadProcessing('/api/detect-beats-offload', formData);

      return {
        success: true,
        data: result,
        offloadUrl,
        processingTime: Date.now() - startTime,
      };
    } catch (error) {
      console.error('❌ Offload beat detection failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async recognizeChordsFromOffloadUrl(
    offloadUrl: string,
    model: string = 'chord-cnn-lstm',
    options: { deleteAfterProcessing?: boolean } = {},
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      const formData = new FormData();
      formData.append('offload_url', offloadUrl);
      formData.append('model', model);
      formData.append('detector', model);
      formData.append('chord_dict', (model === 'btc-sl' || model === 'btc-pl') ? 'large_voca' : 'full');
      formData.append('delete_offload', options.deleteAfterProcessing === false ? '0' : '1');

      const result = await this.postOffloadProcessing('/api/recognize-chords-offload', formData);

      return {
        success: true,
        data: result,
        offloadUrl,
        processingTime: Date.now() - startTime,
      };
    } catch (error) {
      console.error('❌ Offload chord recognition failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async transcribeSheetSageFromOffloadUrl(
    offloadUrl: string,
    videoId?: string,
    options: { deleteAfterProcessing?: boolean } = {},
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      const formData = new FormData();
      formData.append('offload_url', offloadUrl);
      formData.append('delete_offload', options.deleteAfterProcessing === false ? '0' : '1');
      if (videoId) {
        formData.append('videoId', videoId);
      }

      const payload = await this.postOffloadProcessing('/api/transcribe-sheetsage', formData) as {
        success?: boolean;
        data?: unknown;
        error?: string;
      };

      if (!payload?.success || !payload?.data) {
        throw new Error(payload?.error || 'Sheet Sage transcription failed');
      }

      return {
        success: true,
        data: payload.data,
        offloadUrl,
        processingTime: Date.now() - startTime,
      };
    } catch (error) {
      console.error('❌ Sheet Sage offload transcription failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async transcribeSheetSageOffloadUpload(
    audioFile: File,
    videoId?: string,
    onProgress?: (percent: number) => void,
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      if (onProgress) onProgress(10);
      const offloadUrl = await this.uploadToOffload(audioFile);
      if (onProgress) onProgress(35);

      const result = await this.transcribeSheetSageFromOffloadUrl(offloadUrl, videoId, {
        deleteAfterProcessing: true,
      });

      if (onProgress) onProgress(100);

      return {
        ...result,
        offloadUrl,
        processingTime: Date.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Detect beats using the browser offload pipeline.
   */
  async detectBeatsOffloadUpload(
    audioFile: File,
    detector: 'auto' | 'madmom' | 'beat-transformer' = 'beat-transformer',
    onProgress?: (percent: number) => void,
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      // Step 1: Upload to offload storage
      if (onProgress) onProgress(10);
      const offloadUrl = await this.uploadToOffload(audioFile);
      if (onProgress) onProgress(30);

      // Step 2: Send offload URL to Python backend for processing
      // deleteAfterProcessing=true keeps cleanup on the server route and avoids duplicate client delete calls.
      const result = await this.detectBeatsFromOffloadUrl(offloadUrl, detector, {
        deleteAfterProcessing: true,
      });

      const processingTime = Date.now() - startTime;

      if (onProgress) onProgress(100);

      return {
        ...result,
        offloadUrl,
        processingTime,
      };
    } catch (error) {
      console.error('❌ Offload beat detection failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Recognize chords using the browser offload pipeline.
   */
  async recognizeChordsOffloadUpload(
    audioFile: File,
    model: string = 'chord-cnn-lstm',
    onProgress?: (percent: number) => void,
  ): Promise<OffloadUploadResult> {
    const startTime = Date.now();

    try {
      // Step 1: Upload to offload storage
      if (onProgress) onProgress(10);
      const offloadUrl = await this.uploadToOffload(audioFile);
      if (onProgress) onProgress(30);

      // Step 2: Send offload URL to Python backend for processing
      // deleteAfterProcessing=true keeps cleanup on the server route and avoids duplicate client delete calls.
      const result = await this.recognizeChordsFromOffloadUrl(offloadUrl, model, {
        deleteAfterProcessing: true,
      });

      const processingTime = Date.now() - startTime;

      if (onProgress) onProgress(100);

      return {
        ...result,
        offloadUrl,
        processingTime,
      };
    } catch (error) {
      console.error('❌ Offload chord recognition failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Process audio file with environment-based routing.
   * - Localhost development: direct Python backend multipart
   * - Production browser clients: universal offload upload
   */
  async processAudioFile(
    audioFile: File,
    operation: 'detect-beats' | 'recognize-chords',
    options: {
      detector?: 'auto' | 'madmom' | 'beat-transformer';
      model?: string;
      onProgress?: (percent: number) => void;
    } = {},
  ): Promise<OffloadUploadResult> {
    const { detector = 'beat-transformer', model = 'chord-cnn-lstm', onProgress } = options;

    // Universal production offload; local development keeps direct multipart.
    if (this.shouldUseOffloadUpload(audioFile.size)) {
      if (operation === 'detect-beats') {
        return this.detectBeatsOffloadUpload(audioFile, detector, onProgress);
      }

      return this.recognizeChordsOffloadUpload(audioFile, model, onProgress);
    }

    // Return special result indicating to use the standard flow
    return {
      success: false,
      error: 'USE_STANDARD_FLOW',
    };
  }
}

export const offloadUploadService = new OffloadUploadService();
