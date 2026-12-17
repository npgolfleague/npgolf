import { useState, useEffect, useContext } from 'react'
import { AuthContext } from '../context/AuthContext'
import { playersAPI } from '../api'
import { isAdminCapable } from '../utils/roles'

export const EditPlayerModal = ({ player, onClose, onSave }) => {
  const { user } = useContext(AuthContext)
  const isCreateMode = !player?.id
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    phone: '',
    sex: '',
    quota_18: '',
    quota_9: '',
    fedex_points: '',
    tournaments_played: '',
    prize_money: '',
    active: 1,
    role: 'player',
    password: '',
    sms_allowed: 0,
    email_allowed: 1,
    default_tee_name: ''
  })
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState(false)

  // Determine if current user is admin and if they can edit this player
  const isAdmin = isAdminCapable(user)
  const canAssignSuperAdmin = user?.role === 'super_admin'
  const targetIsSuperAdmin = player?.role === 'super_admin'
  const canEdit = (isAdmin || (user?.id === player?.id)) && !(targetIsSuperAdmin && !canAssignSuperAdmin)

  console.log('EditPlayerModal - isAdmin:', isAdmin, 'user:', user)
  console.log('EditPlayerModal - formData.email_allowed:', formData.email_allowed)

  // Debug logging
  useEffect(() => {
    console.log('EditPlayerModal - Current user:', user)
    console.log('EditPlayerModal - Player to edit:', player)
    console.log('EditPlayerModal - isAdmin:', isAdmin)
    console.log('EditPlayerModal - canEdit:', canEdit)
    console.log('EditPlayerModal - isCreateMode:', isCreateMode)
  }, [user, player, isAdmin, canEdit, isCreateMode])

  useEffect(() => {
    if (player) {
      setFormData({
        name: player.name || '',
        email: player.email || '',
        phone: player.phone || '',
        sex: player.sex || '',
        quota_18: player.quota_18 || '',
        quota_9: player.quota_9 || '',
        fedex_points: player.fedex_points || '',
        tournaments_played: player.tournaments_played || '',
        prize_money: player.prize_money || '',
        active: player.active !== undefined ? player.active : 1,
        role: player.role || 'player',
        sms_allowed: player.sms_allowed !== undefined ? player.sms_allowed : 0,
        email_allowed: player.email_allowed !== undefined ? player.email_allowed : 1,
        default_tee_name: player.default_tee_name || ''
      })
    }
  }, [player])

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target
    setFormData(prev => ({
      ...prev,
      [name]: type === 'checkbox' ? (checked ? 1 : 0) : value
    }))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    setSuccess(false)
    setSaving(true)

    try {
      let response
      
      if (isCreateMode) {
        // Creating new player - only admin can do this
        if (!isAdmin) {
          setError('Only administrators can create players')
          setSaving(false)
          return
        }
        
        const dataToCreate = {
          name: formData.name,
          email: formData.email,
          phone: formData.phone || null,
          sex: formData.sex || null,
          quota_18: formData.quota_18 ? Number(formData.quota_18) : null,
          quota_9: formData.quota_9 ? Number(formData.quota_9) : null,
          active: formData.active,
          role: formData.role,
          password: formData.password || null,
          email_allowed: formData.email_allowed
        }
        
        console.log('Creating player with data:', dataToCreate)
        response = await playersAPI.create(dataToCreate)
        console.log('Create response:', response.data)
      } else {
        // Updating existing player
        let dataToUpdate = {}
        
        if (isAdmin) {
          // Admin can update all fields - convert empty strings to null for numeric fields
          dataToUpdate = {
            name: formData.name,
            email: formData.email,
            phone: formData.phone || null,
            sex: formData.sex || null,
            quota_18: formData.quota_18 ? Number(formData.quota_18) : null,
            quota_9: formData.quota_9 ? Number(formData.quota_9) : null,
            active: formData.active,
            role: formData.role,
            // Admins can only turn texts off; the player agrees to them.
            ...(formData.sms_allowed ? {} : { sms_allowed: 0 }),
            email_allowed: formData.email_allowed,
            default_tee_name: formData.default_tee_name || null
          }
        } else {
          // Regular player can only update their own name, email, phone, sex
          dataToUpdate = {
            name: formData.name,
            email: formData.email,
            phone: formData.phone || null,
            sex: formData.sex || null
          }
        }

        console.log('Updating player:', player.id, 'with data:', dataToUpdate)
        response = await playersAPI.update(player.id, dataToUpdate)
        console.log('Update response:', response.data)
      }
      
      setSuccess(true)
      setTimeout(() => {
        onSave(response.data)
        onClose()
      }, 1000)
    } catch (err) {
      console.error('Update error:', err)
      setError(err.response?.data?.error || err.message || 'Failed to update player')
    } finally {
      setSaving(false)
    }
  }

  if (!canEdit) {
    return (
      <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
        <div className="bg-white rounded-lg p-6 max-w-md w-full mx-4">
          <h3 className="text-xl font-bold mb-4 text-gray-800">Access Denied</h3>
          <p className="text-gray-600 mb-4">You don't have permission to edit this player.</p>
          <div className="mb-4 p-3 bg-gray-100 rounded text-sm">
            <p><strong>Your user ID:</strong> {user?.id || 'undefined'}</p>
            <p><strong>Your role:</strong> {user?.role || 'undefined'}</p>
            <p><strong>Player ID:</strong> {player?.id || 'undefined'}</p>
            <p className="mt-2 text-xs text-gray-500">If you just logged in, try logging out and back in to refresh your session.</p>
          </div>
          <button
            onClick={onClose}
            className="w-full bg-gray-500 text-white py-2 rounded hover:bg-gray-600"
          >
            Close
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg p-6 max-w-2xl w-full max-h-[90vh] overflow-y-auto">
        <h3 className="text-2xl font-bold mb-4 text-gray-800">
          {isCreateMode ? 'Add New Player' : (isAdmin ? 'Edit Player' : 'Edit My Profile')}
        </h3>

        {error && (
          <div className="mb-4 p-3 bg-red-100 text-red-700 rounded">{error}</div>
        )}

        {success && (
          <div className="mb-4 p-3 bg-green-100 text-green-700 rounded">
            Player {isCreateMode ? 'created' : 'updated'} successfully!
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
            {/* Name - Always visible */}
            <div>
              <label className="block text-gray-700 font-semibold mb-2">
                Name *
              </label>
              <input
                type="text"
                name="name"
                value={formData.name}
                onChange={handleChange}
                required
                className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            {/* Email - Always visible */}
            <div>
              <label className="block text-gray-700 font-semibold mb-2">
                Email *
              </label>
              <input
                type="email"
                name="email"
                value={formData.email}
                onChange={handleChange}
                required
                className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            {/* Password - Only for create mode */}
            {isCreateMode && (
              <div>
                <label className="block text-gray-700 font-semibold mb-2">
                  Password {isCreateMode ? '' : '(optional)'}
                </label>
                <input
                  type="password"
                  name="password"
                  value={formData.password}
                  onChange={handleChange}
                  placeholder="Min 10 chars, letters & numbers"
                  className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <p className="text-xs text-gray-500 mt-1">Optional - leave blank for passwordless account</p>
              </div>
            )}

            {/* Phone - Always visible */}
            <div>
              <label className="block text-gray-700 font-semibold mb-2">
                Phone
              </label>
              <input
                type="tel"
                name="phone"
                value={formData.phone}
                onChange={handleChange}
                className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            {/* Sex - Always visible */}
            <div>
              <label className="block text-gray-700 font-semibold mb-2">
                Sex
              </label>
              <select
                name="sex"
                value={formData.sex}
                onChange={handleChange}
                className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="">Select...</option>
                <option value="M">Male</option>
                <option value="F">Female</option>
              </select>
            </div>

            {/* Admin-only fields */}
            {isAdmin && (
              <>
                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    18-Hole Quota
                  </label>
                  <input
                    type="number"
                    name="quota_18"
                    value={formData.quota_18}
                    onChange={handleChange}
                    className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    9-Hole Quota
                  </label>
                  <input
                    type="number"
                    name="quota_9"
                    value={formData.quota_9}
                    onChange={handleChange}
                    className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    Paradise Points
                  </label>
                  <input
                    type="number"
                    name="fedex_points"
                    value={formData.fedex_points}
                    readOnly
                    title="Calculated from this league's tournament results"
                    className="w-full px-3 py-2 border border-gray-200 rounded bg-gray-100 text-gray-600 cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    Tournaments Played
                  </label>
                  <input
                    type="number"
                    name="tournaments_played"
                    value={formData.tournaments_played}
                    readOnly
                    title="Calculated from this league's tournament results"
                    className="w-full px-3 py-2 border border-gray-200 rounded bg-gray-100 text-gray-600 cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    Total Prize Money YTD
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    name="prize_money"
                    value={formData.prize_money}
                    readOnly
                    title="Calculated from this league's tournament results"
                    className="w-full px-3 py-2 border border-gray-200 rounded bg-gray-100 text-gray-600 cursor-not-allowed"
                  />
                  <p className="mt-1 text-xs text-gray-500">Points, tournaments played and prize money are calculated from this league's results.</p>
                </div>

                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    Role
                  </label>
                  <select
                    name="role"
                    value={formData.role}
                    onChange={handleChange}
                    className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="player">Player</option>
                    <option value="league_admin">League Admin</option>
                    <option value="admin">Admin</option>
                    {(canAssignSuperAdmin || formData.role === 'super_admin') && (
                      <option value="super_admin" disabled={!canAssignSuperAdmin}>Super Admin</option>
                    )}
                  </select>
                </div>

                {/* Active Checkbox */}
                <div className="flex items-center">
                  <label className="flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      name="active"
                      checked={formData.active === 1}
                      onChange={handleChange}
                      className="mr-2 w-4 h-4"
                    />
                    <span className="text-gray-700 font-semibold">Active</span>
                  </label>
                </div>

                {/* SMS Allowed Checkbox */}
                <div className="flex items-center">
                  <label className="flex items-start">
                    <input
                      type="checkbox"
                      name="sms_allowed"
                      checked={formData.sms_allowed === 1}
                      onChange={handleChange}
                      disabled={isCreateMode || !player?.sms_allowed}
                      className="mr-2 mt-1 w-4 h-4"
                    />
                    <span>
                      <span className="text-gray-700 font-semibold">SMS Allowed</span>
                      <span className="block text-xs text-gray-500">
                        You can turn this off. Only the player can turn it on, from their Text Messages page. Changing the phone number turns it off.
                      </span>
                    </span>
                  </label>
                </div>

                {/* Email Allowed Checkbox */}
                <div className="flex items-center">
                  <label className="flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      name="email_allowed"
                      checked={formData.email_allowed === 1}
                      onChange={handleChange}
                      className="mr-2 w-4 h-4"
                    />
                    <span className="text-gray-700 font-semibold">Email Allowed</span>
                  </label>
                </div>

                {/* Default Tee Name */}
                <div>
                  <label className="block text-gray-700 font-semibold mb-2">
                    Default Tee
                  </label>
                  <input
                    type="text"
                    name="default_tee_name"
                    value={formData.default_tee_name}
                    onChange={handleChange}
                    placeholder="e.g. White, Red, Blue"
                    className="w-full px-3 py-2 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <p className="text-xs text-gray-500 mt-1">Auto-selected when adding player to a tournament</p>
                </div>
              </>
            )}
          </div>

          <div className="flex gap-3">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 bg-blue-600 text-white py-2 px-4 rounded hover:bg-blue-700 disabled:bg-gray-400"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex-1 bg-gray-500 text-white py-2 px-4 rounded hover:bg-gray-600"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
