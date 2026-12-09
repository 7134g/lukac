import muxjs from 'mux.js'

export interface MuxOutput {
  chunks: Uint8Array[]
  hasMedia: boolean
  sawVideo: boolean
  sawAudio: boolean
}

export class TsMuxer {
  private transmuxer: any
  private pending: Uint8Array[] = []
  private initWritten = false
  private mediaWritten = false
  sawVideo = false
  sawAudio = false

  constructor() {
    this.transmuxer = new muxjs.mp4.Transmuxer({ remux: true })
    this.transmuxer.on('data', (segment: any) => {
      if (segment.type === 'video') this.sawVideo = true
      if (segment.type === 'audio') this.sawAudio = true
      if (segment.type === 'combined') {
        this.sawVideo = true
        this.sawAudio = true
      }
      if (segment.initSegment && !this.initWritten) {
        this.pending.push(segment.initSegment)
        this.initWritten = true
      }
      if (segment.data) {
        this.pending.push(segment.data)
        this.mediaWritten = true
      }
    })
  }

  push(data: Uint8Array): void {
    this.transmuxer.push(data)
  }

  flush(): MuxOutput {
    this.transmuxer.flush()
    const chunks = this.pending
    this.pending = []
    return {
      chunks,
      hasMedia: this.mediaWritten,
      sawVideo: this.sawVideo,
      sawAudio: this.sawAudio,
    }
  }
}
