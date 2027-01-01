package app.botkins.audio;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.SystemClock;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.function.BooleanSupplier;

/** Read only a short cache copy. No audio session, input device or network source. */
public final class VoiceSample {
  private static final int MAX_RATE = 96000;
  private static final int OUTPUT_RATE = 16000;
  private final short[] mono = new short[MAX_RATE * 12];
  private int count, rate;

  private static void require(boolean condition) throws IOException {
    if (!condition) throw new IOException("Unsupported recording");
  }

  public static byte[] decode(File file, BooleanSupplier active) throws IOException {
    require(file.isFile() && file.length() > 0 && file.length() <= (8 << 20));
    MediaExtractor input = new MediaExtractor();
    try {
      input.setDataSource(file.getAbsolutePath());
      require(input.getTrackCount() == 1);
      MediaFormat format = input.getTrackFormat(0);
      String mime = format.getString(MediaFormat.KEY_MIME);
      require("audio/raw".equals(mime) || "audio/mp4a-latm".equals(mime) || "audio/mpeg".equals(mime));
      validate(format);
      if (format.containsKey(MediaFormat.KEY_DURATION)) require(format.getLong(MediaFormat.KEY_DURATION) <= 12_100_000L);
      input.selectTrack(0);
      VoiceSample sample = new VoiceSample();
      long deadline = SystemClock.elapsedRealtime() + 15000;
      if ("audio/raw".equals(mime)) {
        ByteBuffer data = ByteBuffer.allocateDirect(1 << 20);
        while (input.getSampleTrackIndex() >= 0) {
          require(active.getAsBoolean() && SystemClock.elapsedRealtime() < deadline);
          data.clear();
          int size = input.readSampleData(data, 0);
          require(size > 0);
          data.position(0);
          data.limit(size);
          sample.append(data, format);
          if (!input.advance()) break;
        }
      } else {
        sample.decompress(input, format, mime, deadline, active);
      }
      require(active.getAsBoolean() && sample.count >= 2 * sample.rate && sample.rate > 0);
      return sample.resample();
    } finally {
      input.release();
    }
  }

  private static void validate(MediaFormat format) throws IOException {
    int hz = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
    int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
    require(hz >= 8000 && hz <= MAX_RATE && (channels == 1 || channels == 2));
  }

  private void decompress(MediaExtractor input, MediaFormat format, String mime, long deadline, BooleanSupplier active) throws IOException {
    MediaCodec decoder = MediaCodec.createDecoderByType(mime);
    try {
      decoder.configure(format, null, null, 0);
      decoder.start();
      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      boolean ended = false;
      while (true) {
        require(active.getAsBoolean() && SystemClock.elapsedRealtime() < deadline);
        int slot = ended ? -1 : decoder.dequeueInputBuffer(5000);
        if (slot >= 0) {
          ByteBuffer buffer = decoder.getInputBuffer(slot);
          require(buffer != null);
          int size = input.readSampleData(buffer, 0);
          if (size < 0) {
            decoder.queueInputBuffer(slot, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            ended = true;
          } else {
            decoder.queueInputBuffer(slot, 0, size, input.getSampleTime(), 0);
            input.advance();
          }
        }
        int index = decoder.dequeueOutputBuffer(info, 5000);
        if (index < 0) continue;
        try {
          if (info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
            ByteBuffer output = decoder.getOutputBuffer(index);
            require(output != null && output.remaining() == info.size);
            append(output, decoder.getOutputFormat(index));
          }
        } finally {
          decoder.releaseOutputBuffer(index, false);
        }
        if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return;
      }
    } finally {
      decoder.release();
    }
  }

  private void append(ByteBuffer data, MediaFormat format) throws IOException {
    validate(format);
    int hz = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
    require(rate == 0 || rate == hz);
    rate = hz;
    int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
    int encoding = format.containsKey(MediaFormat.KEY_PCM_ENCODING)
        ? format.getInteger(MediaFormat.KEY_PCM_ENCODING) : AudioFormat.ENCODING_PCM_16BIT;
    boolean floating = encoding == AudioFormat.ENCODING_PCM_FLOAT;
    require(floating || encoding == AudioFormat.ENCODING_PCM_16BIT);
    int stride = channels * (floating ? 4 : 2);
    require(data.remaining() % stride == 0 && count + data.remaining() / stride <= 12 * rate);
    data.order(ByteOrder.LITTLE_ENDIAN);
    while (data.hasRemaining()) {
      int sum = 0;
      for (int c = 0; c < channels; c++) {
        sum += floating ? Math.max(-32768, Math.min(32767, Math.round(data.getFloat() * 32768))) : data.getShort();
      }
      mono[count++] = (short)(sum / channels);
    }
  }

  // Average the exact source interval for each output sample. Using integer
  // phase avoids accumulating rounding error for 44.1 kHz recordings.
  private byte[] resample() {
    int length = (int)((long)count * OUTPUT_RATE / rate);
    ByteBuffer pcm = ByteBuffer.allocate(length * 2).order(ByteOrder.LITTLE_ENDIAN);
    int source = 0, remaining = OUTPUT_RATE;
    for (int i = 0; i < length; i++) {
      long sum = 0;
      int need = rate;
      while (need > 0) {
        int weight = Math.min(need, remaining);
        sum += (long)mono[source] * weight;
        need -= weight;
        remaining -= weight;
        if (remaining == 0) { source++; remaining = OUTPUT_RATE; }
      }
      pcm.putShort((short)(sum / rate));
    }
    return pcm.array();
  }
}
