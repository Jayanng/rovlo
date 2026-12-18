import { useEffect, useState } from 'react'
import type { RoleAssignment } from '../../contract/src/index.ts'
import { ROLE_TEXT } from '../../contract/src/index.ts'

// Who is using this screen, on this device. The owner runs the shop,
// a shop assistant records sales and stock, and a supplier viewer
// only reads. This choice only changes what this screen shows.
// The service keeps the real roles — sign-in and the merchant
// profile return them — and refuses a call made in the wrong role,
// so this switch can never widen what the service allows.
export type ScreenRole = 'owner' | 'assistant' | 'supplier'

export const ROLE_LABELS: Record<ScreenRole, string> = {
  owner: 'Owner',
  assistant: 'Shop assistant',
  supplier: 'Supplier viewer',
}

const ROLE_KEY = 'rovlo.screen.role'
const ROLE_EVENT = 'rovlo:role'

function readStoredRole(): ScreenRole {
  try {
    const raw = window.sessionStorage.getItem(ROLE_KEY)
    if (raw === 'assistant' || raw === 'supplier') return raw
    return 'owner'
  } catch {
    return 'owner'
  }
}

export function readRole(): ScreenRole {
  return readStoredRole()
}

export function writeRole(role: ScreenRole): void {
  try {
    window.sessionStorage.setItem(ROLE_KEY, role)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
  window.dispatchEvent(new CustomEvent<ScreenRole>(ROLE_EVENT, { detail: role }))
}

// Signing out clears the screen role, so the next sign-in on this
// device starts as owner instead of inheriting a viewer or
// assistant screen left behind by the last person.
export function clearRole(): void {
  try {
    window.sessionStorage.removeItem(ROLE_KEY)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
  window.dispatchEvent(new CustomEvent<ScreenRole>(ROLE_EVENT, { detail: 'owner' }))
}

export function useRole(): [ScreenRole, (role: ScreenRole) => void] {
  const [role, setRole] = useState<ScreenRole>(() => readStoredRole())
  useEffect(() => {
    const onChange = (event: Event) => {
      if (event instanceof CustomEvent) setRole(event.detail as ScreenRole)
      else setRole(readStoredRole())
    }
    window.addEventListener(ROLE_EVENT, onChange)
    window.addEventListener('storage', onChange)
    return () => {
      window.removeEventListener(ROLE_EVENT, onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])
  return [role, writeRole]
}

// What each role may do on screen. Term changes and till setup are
// for the owner. A supplier viewer reads only and changes nothing.
export function roleCanChangeTerms(role: ScreenRole): boolean {
  return role === 'owner'
}

export function roleCanManageTills(role: ScreenRole): boolean {
  return role === 'owner'
}

export function roleCanWrite(role: ScreenRole): boolean {
  return role !== 'supplier'
}

// ----------------------------------------------------------------
// Profile roles: the roles the service returns for the signed-in
// merchant, one per relationship. Screens render actions from
// these, and a 403 naming a required role refreshes them.
// ----------------------------------------------------------------

const PROFILE_ROLES_KEY = 'rovlo.profile.roles'
const PROFILE_ROLES_EVENT = 'rovlo:profile-roles'

function readStoredProfileRoles(): RoleAssignment[] {
  try {
    const raw = window.sessionStorage.getItem(PROFILE_ROLES_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is RoleAssignment =>
        !!item && typeof item === 'object' &&
        typeof (item as RoleAssignment).relationshipId === 'string' &&
        ((item as RoleAssignment).role === 'supplier' || (item as RoleAssignment).role === 'retailer'),
    )
  } catch {
    return []
  }
}

let profileRoles: RoleAssignment[] = readStoredProfileRoles()

export function getProfileRoles(): RoleAssignment[] {
  return profileRoles
}

export function setProfileRoles(roles: RoleAssignment[]): void {
  profileRoles = roles
  try {
    if (roles.length === 0) window.sessionStorage.removeItem(PROFILE_ROLES_KEY)
    else window.sessionStorage.setItem(PROFILE_ROLES_KEY, JSON.stringify(roles))
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
  window.dispatchEvent(new CustomEvent<RoleAssignment[]>(PROFILE_ROLES_EVENT, { detail: roles }))
}

export function useProfileRoles(): RoleAssignment[] {
  const [roles, setRoles] = useState<RoleAssignment[]>(() => getProfileRoles())
  useEffect(() => {
    const onChange = (event: Event) => {
      if (event instanceof CustomEvent) setRoles(event.detail as RoleAssignment[])
      else setRoles(readStoredProfileRoles())
    }
    window.addEventListener(PROFILE_ROLES_EVENT, onChange)
    window.addEventListener('storage', onChange)
    return () => {
      window.removeEventListener(PROFILE_ROLES_EVENT, onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])
  return roles
}

// The merchant's role in one relationship, or null when the
// merchant holds no role there (or the roles have not been read
// yet). A null answer never blocks an action on its own: the
// service is the one that refuses a call made in the wrong role.
export function roleForRelationship(roles: RoleAssignment[], relationshipId: string | null): 'supplier' | 'retailer' | null {
  if (relationshipId === null) return null
  return roles.find((item) => item.relationshipId === relationshipId)?.role ?? null
}

// Whether the merchant may act in the named role in this
// relationship: the matching role, either party for 'party', or
// unknown (no role read yet), which leaves the call to the service.
export function canActAs(
  roles: RoleAssignment[],
  relationshipId: string | null,
  needed: 'retailer' | 'supplier' | 'party',
): boolean {
  const held = roleForRelationship(roles, relationshipId)
  if (held === null) return true
  if (needed === 'party') return true
  return held === needed
}

// Plain words for a refusal that names the role a call needed.
export function requiredRoleCopy(requiredRole: string | null): string | null {
  if (requiredRole === 'retailer') return 'This action is for the retailer in this relationship.'
  if (requiredRole === 'supplier') return 'This action is for the supplier in this relationship.'
  if (requiredRole === 'owner') return 'This action is for the owner of this account.'
  if (requiredRole === 'party') return 'This action is for one of the two sides of this relationship.'
  return null
}

export { ROLE_TEXT }
