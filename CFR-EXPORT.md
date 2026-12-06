# Preserve CFR (if applicable)

Enable this persistent preference under Export options > Advanced options, immediately below Keyframe cut mode. Use the ordinary Export button. The preference is off by default. If enabled, eligible HEVC MOV recordings with stereo PCM s24le at 48 kHz and nominal 60 fps use the CFR engine after checking the actual timestamps of the selected keyframe-expanded intervals. Ineligible profiles/settings or non-CFR intervals use standard LosslessCut export, with an explanation. A failure during CFR processing or final verification stops the export instead of falling back.

The CFR path currently supports single-segment export or merging multiple segments with intermediate files deleted. It uses the normal filename templates and destination, refuses to overwrite an existing output, expands both cut edges to keyframes, and always checks SHA-256. Chapter export, custom track/metadata changes and other incompatible modes use the standard exporter. Some other standard muxer options (e.g. MOV fast start and metadata preservation defaults) are not applied by the CFR engine. This is intentionally a limited implementation of the tested OBS workflow.

The original engine remains unchanged. Tests cover exact decoded frames, PCM samples, overlaps, file-size reduction, and rejection of VFR intervals. DaVinci Resolve compatibility remains a local validation task.
