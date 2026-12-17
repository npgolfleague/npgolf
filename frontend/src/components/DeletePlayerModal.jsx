import { useEffect, useState } from 'react'
import { playersAPI } from '../api'
import { ConfirmModal } from './ConfirmModal'

// Site admins pick which leagues a player leaves, or delete the player for good.
export const DeletePlayerModal = ({ player, onClose, onDone }) => {
  const [leagues, setLeagues] = useState(null)
  const [chosen, setChosen] = useState([])
  const [permanent, setPermanent] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let open = true
    playersAPI.getLeagues(player.id)
      .then(({ data }) => {
        if (!open) return
        setLeagues(data)
        if (data.length === 1) setChosen([data[0].id])
      })
      .catch((err) => open && setError(err.response?.data?.error || "Failed to load the player's leagues"))
    return () => { open = false }
  }, [player.id])

  const toggle = (id) => setChosen(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])

  const handleConfirm = async () => {
    setSaving(true)
    setError('')
    try {
      await playersAPI.delete(player.id, permanent ? { permanent: true } : { league_ids: chosen })
      onDone()
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to delete player')
      setSaving(false)
    }
  }

  const leavesAll = leagues?.length > 0 && chosen.length === leagues.length

  return (
    <ConfirmModal
      isOpen
      title={`Delete ${player.name}`}
      message="Which leagues should this player be removed from?"
      confirmLabel={saving ? 'Working...' : permanent ? 'Delete Permanently' : 'Remove'}
      confirmDisabled={saving || (!permanent && chosen.length === 0)}
      danger
      onConfirm={handleConfirm}
      onCancel={onClose}
    >
      {error && <div role="alert" className="mb-3 p-3 bg-red-100 text-red-700 rounded text-sm">{error}</div>}
      {!leagues && !error && <p className="text-sm text-gray-500">Loading leagues...</p>}
      <div className="space-y-2">
        {leagues?.map(league => (
          <label key={league.id} className={`flex items-center gap-3 text-gray-900 ${permanent ? 'opacity-50' : ''}`}>
            <input
              type="checkbox"
              className="w-4 h-4"
              checked={permanent || chosen.includes(league.id)}
              disabled={permanent || saving}
              onChange={() => toggle(league.id)}
            />
            {league.name}
          </label>
        ))}
      </div>
      {!permanent && (
        <p className="mt-3 text-xs text-gray-600">
          They leave the player list, the standings and any rounds they haven't played. Results of rounds they have played are kept. There is no button to add them back.
          {leavesAll && ' They will not be in any league, so you will not be able to find or delete their account here afterwards.'}
        </p>
      )}
      <label className="mt-4 pt-4 border-t flex items-start gap-3 text-sm text-red-700">
        <input
          type="checkbox"
          className="w-4 h-4 mt-0.5"
          checked={permanent}
          disabled={saving}
          onChange={(e) => setPermanent(e.target.checked)}
        />
        <span>
          <span className="font-semibold">Delete the player permanently instead.</span>{' '}
          This erases their account, scores and results in every league. It can't be undone.
        </span>
      </label>
    </ConfirmModal>
  )
}
