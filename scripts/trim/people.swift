// Detects people in every frame of a video with Apple Vision (on-device, no download).
// usage: swiftc -O people.swift -o people && ./people <video.mp4> <out.json>
// out: {"duration": s, "frames": [{"t": s, "boxes": [[x, y, w, h, conf], ...]}]}
// boxes are normalised, origin top-left (converted from Vision's bottom-left).
import AVFoundation
import Foundation
import Vision

let args = CommandLine.arguments
guard args.count == 3 else { fputs("usage: people <video> <out.json>\n", stderr); exit(2) }
let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
let sem = DispatchSemaphore(value: 0)
var track: AVAssetTrack?
var duration = 0.0
Task {
    track = try? await asset.loadTracks(withMediaType: .video).first
    duration = (try? await asset.load(.duration).seconds) ?? 0
    sem.signal()
}
sem.wait()
guard let vt = track else { fputs("no video track\n", stderr); exit(1) }
let reader = try AVAssetReader(asset: asset)
let output = AVAssetReaderTrackOutput(track: vt, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
reader.add(output)
reader.startReading()

var frames: [[String: Any]] = []
while let sample = output.copyNextSampleBuffer() {
    guard let px = CMSampleBufferGetImageBuffer(sample) else { continue }
    let t = CMSampleBufferGetPresentationTimeStamp(sample).seconds
    let req = VNDetectHumanRectanglesRequest()
    req.upperBodyOnly = false
    let handler = VNImageRequestHandler(cvPixelBuffer: px, options: [:])
    try? handler.perform([req])
    var boxes: [[Double]] = []
    for o in req.results ?? [] {
        let b = o.boundingBox
        boxes.append([Double(b.minX), Double(1 - b.maxY), Double(b.width), Double(b.height), Double(o.confidence)])
    }
    frames.append(["t": t, "boxes": boxes])
}
let doc: [String: Any] = ["duration": duration, "frames": frames]
let data = try JSONSerialization.data(withJSONObject: doc)
try data.write(to: URL(fileURLWithPath: args[2]))
print("\(frames.count) frames")
