// Native LosslessCut packet timestamps, read in the main process. Do not send
// large ffprobe JSON buffers through Electron's legacy remote bridge.
export async function readNativeSnapFrames(input: string, streamIndex: number, probe: (args: string[]) => Promise<Uint8Array>) {
  const data = await probe(['-v', 'error', '-show_packets', '-select_streams', String(streamIndex), '-show_entries', 'packet=pts_time,flags', '-of', 'json', input]);
  const result = JSON.parse(new TextDecoder().decode(data)) as { packets?: { pts_time?: string, flags?: string }[] };
  const frames = (result.packets ?? []).flatMap((packet) => {
    const time = Number(packet.pts_time);
    return Number.isFinite(time) && packet.pts_time != null && packet.pts_time !== ''
      ? [{ time, keyframe: packet.flags?.includes('K') === true }] : [];
  });
  if (frames.length === 0) throw new Error('No video frame timestamps found.');
  return frames;
}
