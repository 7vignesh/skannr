import Navbar from './components/Navbar'
import Hero from './components/Hero'
import Marquee from './components/Marquee'
import Problem from './components/Problem'
import TokenSavings from './components/TokenSavings'
import HowItWorks from './components/HowItWorks'
import Features from './components/Features'
import LanguageSupport from './components/LanguageSupport'
import Install from './components/Install'
import Privacy from './components/Privacy'
import CliReference from './components/CliReference'
import WorksWith from './components/WorksWith'
import AgentMode from './components/AgentMode'
import Footer from './components/Footer'

export default function Landing() {
  return (
    <div className="relative min-h-screen overflow-x-hidden bg-bg font-sans text-fg">
      <div className="site-grain" aria-hidden />
      <Navbar />
      <Hero />
      <Marquee />
      <Problem />
      <TokenSavings />
      <HowItWorks />
      <Features />
      <LanguageSupport />
      <Install />
      <CliReference />
      <WorksWith />
      <AgentMode />
      <Privacy />
      <Footer />
    </div>
  )
}
