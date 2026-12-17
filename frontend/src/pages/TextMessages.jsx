import { useState, useEffect } from 'react'
import { playersAPI } from '../api'

// The signed-in player's own choice about text messages. Nobody else can agree
// for them; an admin can only turn texts off.
export const TextMessages = () => {
  const [status, setStatus] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')

  useEffect(() => {
    playersAPI.getMyTexting()
      .then((res) => setStatus(res.data))
      .catch((err) => setError(err.response?.data?.error || 'Failed to load your text message choice'))
  }, [])

  const handleChange = async (e) => {
    const agree = e.target.checked
    setSaving(true)
    setError('')
    setSaved('')
    try {
      const res = await playersAPI.setMyTexting(agree)
      setStatus((prev) => ({ ...prev, sms_allowed: res.data.sms_allowed }))
      setSaved(res.data.sms_allowed ? 'Saved. You have agreed to text messages.' : 'Saved. You will not get any more text messages.')
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to save your choice')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="max-w-2xl mx-auto p-6">
      <h1 className="text-2xl font-bold text-slate-900">Text Messages</h1>
      <p className="text-slate-500 text-sm mt-1 mb-6">Choose whether you get texts about tournaments</p>

      {error && <div className="mb-4 p-3 bg-red-100 text-red-700 rounded" role="alert">{error}</div>}
      {saved && <div className="mb-4 p-3 bg-green-100 text-green-700 rounded" role="status">{saved}</div>}

      {!status ? (!error && <p className="text-gray-500">Loading...</p>) : (
        <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6 space-y-4">
          {!status.league_texting_on && (
            <p className="p-3 bg-slate-100 text-slate-700 rounded text-sm">
              Your league isn't sending text messages right now. Your choice is saved for if it starts.
            </p>
          )}
          <p className="text-sm text-gray-700">
            Mobile number: <span className="font-semibold">{status.phone || 'none on your account'}</span>.
            Ask your league admin to change it. If it changes, you'll need to agree again.
          </p>
          <label htmlFor="my-texting" className="flex items-start cursor-pointer">
            <input
              id="my-texting"
              type="checkbox"
              checked={status.sms_allowed}
              onChange={handleChange}
              disabled={saving || (!status.phone && !status.sms_allowed)}
              className="mt-1 mr-3 h-4 w-4"
            />
            <span className="text-sm text-gray-700">
              I agree to receive SMS text messages from NPGOLF at this phone number.
              I understand I will receive tournament notifications and updates. Message and data rates may apply.
              I can reply STOP to opt out at any time. See our{' '}
              <a href="/sms-consent" target="_blank" rel="noreferrer" className="text-blue-600 hover:underline">SMS consent policy</a>.
            </span>
          </label>
          <p className="text-xs text-gray-500">
            If you replied STOP before, also text START to the same number, or your carrier will keep blocking our texts.
          </p>
        </div>
      )}
    </div>
  )
}
