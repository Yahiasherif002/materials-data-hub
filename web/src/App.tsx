import { useEffect, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { request, send, signIn } from './api.ts'
import type { Curve, Detail, Session, Summary, TensileResult } from './api.ts'

const ROLES = ['viewer', 'editor', 'admin']
const NEW_MATERIAL_FIELDS = ['designation', 'standard', 'name', 'category']
const NO_FILTER = { q: '', category: '', minDensity: '', maxDensity: '' }

function Chart({ label, curve }: { label: string; curve: Curve }) {
  const [width, height, pad] = [360, 190, 40]
  const xs = curve.points.map(([x]) => x)
  const ys = curve.points.map(([, y]) => y)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const place = ([x, y]: [number, number]) => [
    pad + ((x - x0) / (x1 - x0 || 1)) * (width - 2 * pad),
    height - pad - ((y - y0) / (y1 - y0 || 1)) * (height - 2 * pad),
  ]
  const caption = `${label} (${curve.unit}) against ${curve.x.toLowerCase()} (${curve.xUnit})`

  return (
    <figure>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={caption}>
        <polyline className="axis" points={`${pad},${pad / 2} ${pad},${height - pad} ${width - pad / 2},${height - pad}`} />
        <polyline className="curve" points={curve.points.map((point) => place(point).join(',')).join(' ')} />
        {curve.points.map((point) => {
          const [cx, cy] = place(point)
          return (
            <circle key={point[0]} cx={cx} cy={cy} r="3.5">
              <title>{`${point[0]} ${curve.xUnit}: ${point[1]} ${curve.unit}`}</title>
            </circle>
          )
        })}
        <text x={pad} y={height - pad + 18}>{x0}</text>
        <text x={width - pad} y={height - pad + 18} textAnchor="end">{x1}</text>
        <text x={pad - 6} y={height - pad} textAnchor="end">{y0}</text>
        <text x={pad - 6} y={pad + 4} textAnchor="end">{y1}</text>
      </svg>
      <figcaption>{caption}</figcaption>
    </figure>
  )
}

export function App() {
  const [role, setRole] = useState('viewer')
  const [session, setSession] = useState<Session>()
  const [filter, setFilter] = useState(NO_FILTER)
  const [materials, setMaterials] = useState<Summary[]>([])
  const [selected, setSelected] = useState<string>()
  const [detail, setDetail] = useState<Detail>()
  const [editing, setEditing] = useState<string>()
  const [tensile, setTensile] = useState<TensileResult>()
  const [message, setMessage] = useState('')

  const report = (error: unknown) => setMessage(error instanceof Error ? error.message : String(error))
  const can = (needed: string) => ROLES.indexOf(session?.user.role ?? '') >= ROLES.indexOf(needed)

  useEffect(() => {
    let stale = false
    signIn(role)
      .then(() => request<Session>('/session'))
      .then((next) => stale || setSession(next))
      .catch(report)
    return () => {
      stale = true
    }
  }, [role])

  useEffect(() => {
    if (!session) return
    let stale = false
    const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== ''))
    request<Summary[]>(`/materials?${query}`)
      .then((found) => stale || setMaterials(found))
      .catch(report)
    return () => {
      stale = true
    }
  }, [session, filter])

  useEffect(() => {
    if (!session || !selected) return
    let stale = false
    request<Detail>(`/materials/${selected}`)
      .then((found) => stale || setDetail(found))
      .catch(report)
    return () => {
      stale = true
    }
  }, [session, selected])

  function open(key: string) {
    setSelected(key)
    setEditing(undefined)
    setTensile(undefined)
    setMessage('')
  }

  async function change(work: () => Promise<unknown>) {
    setMessage('')
    try {
      await work()
    } catch (error) {
      report(error)
    }
    setSession(await request<Session>('/session').catch(() => session))
  }

  function saveProperty(name: string, event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = Number(new FormData(event.currentTarget).get('value'))
    change(async () => {
      await send('PUT', `/materials/${selected}/properties/${name}`, { value }, detail?.material._rev)
      setEditing(undefined)
    })
  }

  function uploadTensileTest(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    change(async () => {
      const { result } = await request<{ result: TensileResult }>(`/materials/${selected}/tensile-test`, {
        method: 'POST',
        headers: { 'content-type': 'text/csv', 'if-match': `"${detail?.material._rev}"` },
        body: await file.text(),
      })
      setTensile(result)
    }).finally(() => {
      input.value = ''
    })
  }

  function linkEquivalent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    change(async () => {
      await send('POST', `/materials/${selected}/equivalents`, { to: new FormData(form).get('to') })
      form.reset()
    })
  }

  function createMaterial(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    change(async () => {
      const created = await send<Summary>('POST', '/materials', Object.fromEntries(new FormData(form)))
      form.reset()
      open(created._key)
    })
  }

  if (!session) return <p className="message">{message || 'Loading…'}</p>

  const material = detail?.material

  return (
    <>
      <header>
        <h1>Materials Data Hub</h1>
        <label>
          Signed in as
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            {ROLES.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        </label>
      </header>

      <p className="message" role="alert">
        {message}
      </p>

      <main>
        <section className="catalog" aria-label="Catalog">
          <div className="filters">
            <label>
              Search
              <input type="search" value={filter.q} onChange={(event) => setFilter({ ...filter, q: event.target.value })} />
            </label>
            <label>
              Category
              <select value={filter.category} onChange={(event) => setFilter({ ...filter, category: event.target.value })}>
                <option value="">All</option>
                {session.categories.map((category) => (
                  <option key={category}>{category}</option>
                ))}
              </select>
            </label>
            <label>
              Density from ({session.properties.density.unit})
              <input type="number" min="0" value={filter.minDensity} onChange={(event) => setFilter({ ...filter, minDensity: event.target.value })} />
            </label>
            <label>
              Density to
              <input type="number" min="0" value={filter.maxDensity} onChange={(event) => setFilter({ ...filter, maxDensity: event.target.value })} />
            </label>
          </div>

          <p className="count">{materials.length} materials</p>
          <ul>
            {materials.map((item) => (
              <li key={item._key}>
                <button aria-current={item._key === selected} onClick={() => open(item._key)}>
                  <strong>{item.designation}</strong>
                  <span>{item.name}</span>
                  <small>
                    {item.standard} · {item.category}
                    {item.properties.density && ` · ${item.properties.density.value} ${item.properties.density.unit}`}
                  </small>
                </button>
              </li>
            ))}
          </ul>

          {can('admin') && (
            <form className="stack" onSubmit={createMaterial}>
              <h2>New material</h2>
              {NEW_MATERIAL_FIELDS.map((field) => (
                <label key={field}>
                  {field[0].toUpperCase() + field.slice(1)}
                  <input name={field} required maxLength={120} />
                </label>
              ))}
              <button>Add material</button>
            </form>
          )}
        </section>

        <section className="detail" aria-label="Material">
          {!detail || !material ? (
            <p>Select a material to see its properties.</p>
          ) : (
            <>
              <h2>{material.designation}</h2>
              <p>
                {material.name} · {material.standard} · {material.category}
              </p>

              <h3>Properties</h3>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Property</th>
                    <th scope="col">Value</th>
                    <th scope="col">Source</th>
                    {can('editor') && <th scope="col">Action</th>}
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(session.properties).map(([name, spec]) => {
                    const current = material.properties[name]
                    return (
                      <tr key={name}>
                        <th scope="row">{spec.label}</th>
                        {editing === name ? (
                          <td colSpan={3}>
                            <form className="inline" onSubmit={(event) => saveProperty(name, event)}>
                              <input
                                name="value"
                                type="number"
                                step="any"
                                min="0"
                                max={spec.max}
                                defaultValue={current?.value}
                                aria-label={`${spec.label} ${spec.unit}`}
                                required
                                autoFocus
                              />
                              {spec.unit}
                              <button>Save</button>
                              <button type="button" onClick={() => setEditing(undefined)}>
                                Cancel
                              </button>
                            </form>
                          </td>
                        ) : (
                          <>
                            <td>{current ? `${current.value} ${current.unit}` : '—'}</td>
                            <td>{current?.source}</td>
                            {can('editor') && (
                              <td>
                                <button aria-label={`Edit ${spec.label}`} onClick={() => setEditing(name)}>
                                  Edit
                                </button>
                              </td>
                            )}
                          </>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>

              {Object.entries(material.curves).map(([name, curve]) => (
                <Chart key={name} label={session.properties[name]?.label ?? name} curve={curve} />
              ))}

              {can('editor') && (
                <>
                  <h3>Tensile test</h3>
                  <label className="stack">
                    Upload a stress-strain curve as CSV with the columns strain (mm/mm, not percent) and stress (MPa)
                    <input type="file" accept=".csv,text/csv" onChange={uploadTensileTest} />
                  </label>
                  {tensile && (
                    <p className="result">
                      Computed and saved: Young's modulus {tensile.youngs_modulus_gpa} GPa, yield strength {tensile.yield_strength_mpa} MPa,
                      ultimate tensile strength {tensile.ultimate_tensile_strength_mpa} MPa.
                    </p>
                  )}
                </>
              )}

              <h3>Equivalent designations</h3>
              {detail.equivalents.length === 0 && <p>None recorded.</p>}
              <ul className="plain">
                {detail.equivalents.map((equivalent) => (
                  <li key={equivalent._key}>
                    <button className="link" onClick={() => open(equivalent._key)}>
                      {equivalent.designation}
                    </button>{' '}
                    <small>
                      {equivalent.standard} · {equivalent.hops === 1 ? 'linked directly' : `${equivalent.hops} links away`}
                      {equivalent.properties > 0 && ` · ${equivalent.properties} properties recorded`}
                    </small>
                  </li>
                ))}
              </ul>
              {can('editor') && (
                <form className="inline" onSubmit={linkEquivalent}>
                  <label>
                    Link an equivalent
                    <select name="to" required defaultValue="">
                      <option value="" disabled>
                        Choose a material
                      </option>
                      {materials
                        .filter((item) => item._key !== material._key && !detail.equivalents.some((linked) => linked._key === item._key))
                        .map((item) => (
                          <option key={item._key} value={item._key}>
                            {item.designation}
                          </option>
                        ))}
                    </select>
                  </label>
                  <button>Link</button>
                </form>
              )}

              <h3>Change history</h3>
              {detail.changes.length === 0 && <p>No changes yet.</p>}
              <ol className="plain">
                {detail.changes.map((entry) => (
                  <li key={entry.at + entry.property}>
                    <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time> · {entry.by} set{' '}
                    {session.properties[entry.property]?.label ?? entry.property} to {entry.to.value} {entry.to.unit}
                    {entry.from && ` (was ${entry.from.value})`} · {entry.to.source}
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </main>
    </>
  )
}
