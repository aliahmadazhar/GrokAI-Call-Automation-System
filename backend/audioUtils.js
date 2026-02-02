const MU_LAW_BIAS = 0x84;
const MU_LAW_MAX = 32635;

function mulawDecodeSample(muLawByte) {
  const mu = ~muLawByte;
  const sign = (mu & 0x80) ? -1 : 1;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  const sample = ((mantissa << 1) + 1) << (exponent + 2);
  return sign * (sample - MU_LAW_BIAS);
}

function mulawEncodeSample(sample) {
  let pcm = sample;
  let sign = 0;

  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }

  if (pcm > MU_LAW_MAX) {
    pcm = MU_LAW_MAX;
  }

  pcm += MU_LAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent -= 1;
  }

  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  const muLawByte = ~(sign | (exponent << 4) | mantissa);
  return muLawByte & 0xff;
}

function mulawToPcm16(mulawBase64) {
  const mulawBuffer = Buffer.from(mulawBase64, 'base64');
  const pcmBuffer = Buffer.allocUnsafe(mulawBuffer.length * 2);

  for (let i = 0; i < mulawBuffer.length; i += 1) {
    const sample = mulawDecodeSample(mulawBuffer[i]);
    pcmBuffer.writeInt16LE(sample, i * 2);
  }

  return pcmBuffer.toString('base64');
}

function pcm16ToMulaw(pcm16Base64) {
  const pcmBuffer = Buffer.from(pcm16Base64, 'base64');
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  const mulawBuffer = Buffer.allocUnsafe(sampleCount);

  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcmBuffer.readInt16LE(i * 2);
    mulawBuffer[i] = mulawEncodeSample(sample);
  }

  return mulawBuffer.toString('base64');
}

function resampleAudio(base64Audio, fromRate, toRate) {
  if (fromRate === toRate) {
    return base64Audio;
  }

  const inputBuffer = Buffer.from(base64Audio, 'base64');
  const inputSamples = new Int16Array(
    inputBuffer.buffer,
    inputBuffer.byteOffset,
    Math.floor(inputBuffer.length / 2)
  );

  const ratio = toRate / fromRate;
  const outputLength = Math.max(1, Math.round(inputSamples.length * ratio));
  const outputSamples = new Int16Array(outputLength);

  for (let i = 0; i < outputLength; i += 1) {
    const srcIndex = i / ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, inputSamples.length - 1);
    const fraction = srcIndex - srcIndexFloor;

    const sample1 = inputSamples[srcIndexFloor];
    const sample2 = inputSamples[srcIndexCeil];
    const interpolated = sample1 + (sample2 - sample1) * fraction;

    const clamped = Math.max(-32768, Math.min(32767, Math.round(interpolated)));
    outputSamples[i] = clamped;
  }

  const outputBuffer = Buffer.from(
    outputSamples.buffer,
    outputSamples.byteOffset,
    outputSamples.byteLength
  );

  return outputBuffer.toString('base64');
}

module.exports = {
  mulawToPcm16,
  pcm16ToMulaw,
  resampleAudio,
};
