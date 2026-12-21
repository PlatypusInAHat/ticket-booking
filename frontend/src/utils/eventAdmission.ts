import { waitingRoomAPI } from "@/services/api"
import { getDeviceFingerprint } from "@/utils/deviceFingerprint"
import type { QueueState } from "@/components/WaitingRoom"

const storageKey = "ticketstage.eventAdmission"

type Admission = { token: string; userId: string; eventIds: string[]; expiresAt: number }

export function readAdmission(userId: string, eventIds: string[]): Admission | null {
  try {
    const pass = JSON.parse(sessionStorage.getItem(storageKey) || "null")
    return userId && eventIds.length && pass?.userId === userId && pass.expiresAt > Date.now() &&
      typeof pass.token === "string" && eventIds.every(id => pass.eventIds.includes(id)) ? pass : null
  } catch { return null }
}

export function clearAdmission() { sessionStorage.removeItem(storageKey) }

export async function enterEvent(userId: string, eventIds: string[], signal: AbortSignal, showQueue: (q: QueueState) => void): Promise<Admission> {
  const existing = readAdmission(userId, eventIds)
  if (existing) return existing
  const deviceFingerprint = await getDeviceFingerprint()
  signal.throwIfAborted()
  const join = await waitingRoomAPI.join({ eventIds, deviceFingerprint })
  const deadline = Date.now() + 30 * 60_000
  let startPosition = 0
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const response = await waitingRoomAPI.getStatus(join.data.data.entryToken)
    signal.throwIfAborted()
    const status = response.data.data
    if (status.state === "admitted") {
      const pass = { token: status.accessToken, userId, eventIds, expiresAt: status.expiresAt ?? Date.now() + status.expiresIn * 1000 }
      sessionStorage.setItem(storageKey, JSON.stringify(pass))
      return pass
    }
    startPosition = Math.max(startPosition, status.position)
    showQueue({ position: status.position, estimatedWaitSeconds: status.estimatedWaitSeconds, startPosition })
    await new Promise(resolve => window.setTimeout(resolve, (status.retryAfterSeconds || 5) * 1000))
  }
  throw new Error("Your place in the waiting room expired. Open the event again to rejoin.")
}
