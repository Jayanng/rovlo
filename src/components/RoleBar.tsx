import { ROLE_LABELS, useRole } from '../api/roles'
import type { ScreenRole } from '../api/roles'

// The person using this screen, chosen on this device. An assistant
// sees no term or till controls. A supplier viewer reads only.
export function RoleBar() {
  const [role, setRole] = useRole()

  return (
    <section className="rolebar" aria-label="Who is using this screen">
      <div className="field">
        <label htmlFor="screen-role">Using Rovlo as</label>
        <select
          id="screen-role"
          value={role}
          onChange={(event) => setRole(event.target.value as ScreenRole)}
        >
          {(Object.keys(ROLE_LABELS) as ScreenRole[]).map((option) => (
            <option key={option} value={option}>
              {ROLE_LABELS[option]}
            </option>
          ))}
        </select>
      </div>
      {role === 'assistant' && (
        <p className="hint">
          Term changes and till setup are hidden for assistants. Only the owner changes terms or tills.
        </p>
      )}
      {role === 'supplier' && (
        <p className="hint">You are viewing only. Nothing on this screen can change a record.</p>
      )}
      <p className="hint">
        This only changes what this screen shows on this device. Never share your sign-in.
      </p>
    </section>
  )
}
