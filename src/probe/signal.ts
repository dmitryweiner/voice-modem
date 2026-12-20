// Shared by the probe page and `scripts/probe.mjs`, which imports this file as it is.

/**
 * The text of the frame that ends what the receiver is given when its speed is
 * measured (`probe-end.wav`): never in a recording, so the first time the
 * receiver tells it, it has been through everything before it.
 */
export const END_TEXT = 'Probe: the end of the measurement';
