import { useEffect, useState } from 'react'

export const THEME_KEY = 'skannr-theme'

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

/**
 * Reads the theme set by the inline script in index.html. Toggling stores the
 * choice and notifies any other mounted toggles; without a stored choice the
 * theme follows the operating system.
 */
export function useTheme() {
  const [theme, setTheme] = useState(currentTheme)

  useEffect(() => {
    const onChange = (event) => setTheme(event.detail)
    window.addEventListener('skannr-theme-change', onChange)

    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onSystemChange = (event) => {
      if (localStorage.getItem(THEME_KEY)) return
      const next = event.matches ? 'dark' : 'light'
      document.documentElement.dataset.theme = next
      setTheme(next)
    }
    media.addEventListener('change', onSystemChange)

    return () => {
      window.removeEventListener('skannr-theme-change', onChange)
      media.removeEventListener('change', onSystemChange)
    }
  }, [])

  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    localStorage.setItem(THEME_KEY, next)
    window.dispatchEvent(new CustomEvent('skannr-theme-change', { detail: next }))
  }

  return { theme, toggle }
}
