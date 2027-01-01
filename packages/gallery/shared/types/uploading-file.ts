import type { UploadPreparationResponse } from '@chronoframe/contracts/upload'
import type { UploadQueueStatus } from '../utils/upload-status'

export interface UploadingFile {
  file: File
  fileName: string
  fileId: string
  status: UploadQueueStatus
  stage?: string | null
  progress?: number
  error?: string
  warning?: string
  taskId?: number
  signedUrlResponse?: UploadPreparationResponse
  uploadProgress?: {
    loaded: number
    total: number
    percentage: number
    speed?: number
    timeRemaining?: number
    speedText?: string
    timeRemainingText?: string
  }
  canAbort?: boolean
  abortUpload?: () => void
  /**
   * Upload options captured at enqueue time so a manual retry replays the
   * exact same request instead of whatever the form currently shows.
   */
  albumId?: number
  eraseLocation?: boolean
  /**
   * True when the queue still holds the runner for this entry, so a failed
   * entry can be retried in place. Entries reconstructed from server jobs
   * have no runner and must use their own job-level retry instead.
   */
  retryable?: boolean
}
