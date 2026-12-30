import type { SeatStreamEvent } from '@seatlock/shared';

export interface RedisPublisherLike {
  publish(channel: string, message: string): Promise<number>;
}

/** Builds the Redis Pub/Sub channel name carrying seat state updates for an event. */
export function eventChannel(eventId: string): string {
  return `event:${eventId}:seats`;
}

/** Publishes a serialized seat stream event to all subscribers watching an event. */
export async function publishSeatEvent(
  redis: RedisPublisherLike,
  eventId: string,
  payload: SeatStreamEvent,
): Promise<void> {
  await redis.publish(eventChannel(eventId), JSON.stringify(payload));
}
