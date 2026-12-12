import React, { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Library,
  FolderTree,
  Search,
  Network,
  ListChecks,
  Gauge,
  Plus,
  Sun,
  Moon,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { apiRequest, setAuthToken } from './lib/api';
import { UI_TEXT } from './i18n/messages';
import type {
  AcademicNode,
  CollectionRecord,
  Locale,
  SeriesRecord,
  SourceRecord,
  ThemeMode,
  UserProfile,
} from './shared/types';
import { AuthScreen } from './components/AuthScreen';
import { AddSourceModal } from './components/AddSourceModal';
import { DashboardView, type DashboardData } from './pages/DashboardView';
import { LibraryView } from './pages/LibraryView';
import { AcademicHierarchyView } from './pages/AcademicHierarchyView';
import { SearchView } from './pages/SearchView';
import { KnowledgeGraphView } from './pages/KnowledgeGraphView';
import { QueueView } from './pages/QueueView';
import { UsageAndAuditView } from './pages/UsageAndAuditView';

type NavTab = 'dashboard' | 'library' | 'hierarchy' | 'search' | 'knowledge' | 'queue' | 'usage';

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; errorMessage: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, errorMessage: error?.message || 'حدث خطأ غير متوقع أثناء عرض الصفحة' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          dir="rtl"
          className="min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex items-center justify-center p-6"
        >
          <div className="max-w-md w-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl p-6 space-y-4 text-center">
            <h2 className="font-display text-2xl font-bold text-[var(--status-danger)]">
              تعذر عرض الواجهة
            </h2>
            <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
              {this.state.errorMessage}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-sm font-medium rounded-md bg-[var(--accent-emerald)] text-white cursor-pointer"
            >
              إعادة تحميل التطبيق
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function MirqahApp() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [locale, setLocale] = useState<Locale>('ar');
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Shared workspace state
  const [dashboardData, setDashboardData] = useState<DashboardData | null>(null);
  const [sources, setSources] = useState<SourceRecord[]>([]);
  const [academicNodes, setAcademicNodes] = useState<AcademicNode[]>([]);
  const [seriesList, setSeriesList] = useState<SeriesRecord[]>([]);
  const [collections, setCollections] = useState<CollectionRecord[]>([]);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  // Cross-view deep links
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);

  // Sync HTML dir, lang, and Tailwind v4 .dark class
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  }, [locale]);

  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [theme]);

  const refreshWorkspace = useCallback(async () => {
    setLoadingWorkspace(true);
    setWorkspaceError(null);
    try {
      const [dash, srcRes, nodeRes, serRes, colRes] = await Promise.all([
        apiRequest<DashboardData>('/api/dashboard'),
        apiRequest<{ sources: SourceRecord[] }>('/api/library/sources'),
        apiRequest<{ nodes: AcademicNode[] }>('/api/academic-nodes'),
        apiRequest<{ series: SeriesRecord[] }>('/api/series'),
        apiRequest<{ collections: CollectionRecord[] }>('/api/collections'),
      ]);
      setDashboardData(dash);
      setSources(srcRes.sources);
      setAcademicNodes(nodeRes.nodes);
      setSeriesList(serRes.series);
      setCollections(colRes.collections);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'تعذر تحميل بيانات المكتبة');
    } finally {
      setLoadingWorkspace(false);
    }
  }, []);

  useEffect(() => {
    if (user) {
      setLocale(user.preferredLocale === 'en' ? 'en' : 'ar');
      setTheme(user.preferredTheme === 'dark' ? 'dark' : 'light');
      void refreshWorkspace();
    }
  }, [user, refreshWorkspace]);

  const handleToggleLocale = async () => {
    const next: Locale = locale === 'ar' ? 'en' : 'ar';
    setLocale(next);
    if (user) {
      try {
        await apiRequest('/api/auth/preferences', {
          method: 'PATCH',
          body: { preferredLocale: next },
        });
      } catch {
        // Keep UI change smoothly
      }
    }
  };

  const handleToggleTheme = async () => {
    const next: ThemeMode = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    if (user) {
      try {
        await apiRequest('/api/auth/preferences', {
          method: 'PATCH',
          body: { preferredTheme: next },
        });
      } catch {
        // Keep UI change smoothly
      }
    }
  };

  const handleSignOut = () => {
    setAuthToken(null);
    setUser(null);
    setDashboardData(null);
    setSources([]);
    setAcademicNodes([]);
    setActiveTab('dashboard');
  };

  const handleSeedSample = async () => {
    await apiRequest('/api/workspace/seed-sample', { method: 'POST' });
    await refreshWorkspace();
  };

  if (!user) {
    return (
      <AuthScreen
        locale={locale}
        onToggleLocale={() => void handleToggleLocale()}
        onAuthenticated={(u) => setUser(u)}
      />
    );
  }

  const t = UI_TEXT[locale];
  const navItems: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
    { id: 'library', label: t.nav.library, icon: Library },
    { id: 'hierarchy', label: t.nav.hierarchy, icon: FolderTree },
    { id: 'search', label: t.nav.search, icon: Search },
    { id: 'knowledge', label: t.nav.knowledge, icon: Network },
    { id: 'queue', label: t.nav.queue, icon: ListChecks },
    { id: 'usage', label: t.nav.usage, icon: Gauge },
  ];

  const currentTitle = navItems.find((item) => item.id === activeTab)?.label ?? t.nav.dashboard;

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex">
      {/* Sidebar Desktop + Mobile Drawer */}
      <aside
        className={`fixed inset-y-0 start-0 z-40 w-[260px] bg-[var(--bg-surface)] border-e border-[var(--border-subtle)] flex flex-col transition-transform lg:translate-x-0 lg:static ${
          mobileMenuOpen
            ? 'translate-x-0'
            : locale === 'ar'
              ? 'translate-x-full'
              : '-translate-x-full'
        }`}
      >
        <div className="px-5 py-5 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div>
            <div className="font-display text-3xl font-bold text-[var(--accent-emerald)] leading-none">
              {t.appName}
            </div>
            <div className="text-[11px] text-[var(--ink-muted)] mt-1">{t.appSubtitle}</div>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden p-1 text-[var(--ink-secondary)] cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-md text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[var(--border-subtle)] space-y-3">
          <div className="text-xs">
            <div className="font-semibold text-[var(--ink-primary)] truncate">{user.displayName}</div>
            <div className="text-[var(--ink-muted)] truncate" dir="ltr">
              {user.email}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void handleToggleTheme()}
              className="flex-1 py-1.5 px-2.5 text-xs rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
              <span>{theme === 'light' ? t.darkMode : t.lightMode}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleToggleLocale()}
              className="py-1.5 px-2.5 text-xs rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              {locale === 'ar' ? 'EN' : 'AR'}
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="p-1.5 text-[var(--ink-secondary)] hover:text-[var(--status-danger)] rounded-md border border-[var(--border-subtle)] cursor-pointer"
              title={t.signOut}
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Clean 3-Zone Header */}
        <header className="sticky top-0 z-30 bg-[var(--bg-surface)]/95 backdrop-blur border-b border-[var(--border-subtle)] px-5 sm:px-7 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 rounded-md border border-[var(--border-subtle)] text-[var(--ink-secondary)] cursor-pointer"
            >
              <Menu className="w-4 h-4" />
            </button>
            <h1 className="font-display text-2xl font-bold text-[var(--ink-primary)] truncate">
              {currentTitle}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="px-4 py-2 text-xs sm:text-sm font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white flex items-center gap-1.5 shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t.addSource}</span>
          </button>
        </header>

        <main className="flex-1 max-w-7xl w-full mx-auto px-5 sm:px-7 py-6">
          {workspaceError && (
            <div className="mb-5 p-3.5 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-sm text-[var(--status-danger)] flex items-center justify-between gap-3">
              <span>{workspaceError}</span>
              <button
                type="button"
                onClick={() => void refreshWorkspace()}
                className="px-3 py-1 text-xs font-medium rounded border border-[var(--status-danger)]/40 hover:bg-[var(--bg-surface)] cursor-pointer shrink-0"
              >
                {locale === 'ar' ? 'إعادة المحاولة' : 'Retry'}
              </button>
            </div>
          )}
          {activeTab === 'dashboard' && (
            <DashboardView
              locale={locale}
              data={dashboardData}
              loading={loadingWorkspace}
              onOpenAddSource={() => setShowAddModal(true)}
              onOpenSource={(id) => {
                setSelectedSourceId(id);
                setActiveTab('library');
              }}
              onOpenTopic={(id) => {
                setSelectedTopicId(id);
                setActiveTab('knowledge');
              }}
              onNavigate={(tab) => setActiveTab(tab)}
              onSeedSample={handleSeedSample}
            />
          )}

          {activeTab === 'library' && (
            <LibraryView
              locale={locale}
              sources={sources}
              academicNodes={academicNodes}
              seriesList={seriesList}
              collections={collections}
              initialSelectedSourceId={selectedSourceId}
              onClearInitialSelection={() => setSelectedSourceId(null)}
              onRefresh={refreshWorkspace}
              onOpenAddSource={() => setShowAddModal(true)}
            />
          )}

          {activeTab === 'hierarchy' && (
            <AcademicHierarchyView
              locale={locale}
              nodes={academicNodes}
              sources={sources}
              onRefresh={refreshWorkspace}
              onOpenSource={(id) => {
                setSelectedSourceId(id);
                setActiveTab('library');
              }}
            />
          )}

          {activeTab === 'search' && (
            <SearchView
              locale={locale}
              academicNodes={academicNodes}
              seriesList={seriesList}
              collections={collections}
              onOpenSource={(id) => {
                setSelectedSourceId(id);
                setActiveTab('library');
              }}
              onOpenTopic={(id) => {
                setSelectedTopicId(id);
                setActiveTab('knowledge');
              }}
            />
          )}

          {activeTab === 'knowledge' && (
            <KnowledgeGraphView
              locale={locale}
              sources={sources}
              initialSelectedTopicId={selectedTopicId}
              onClearInitialTopic={() => setSelectedTopicId(null)}
              onOpenSource={(id) => {
                setSelectedSourceId(id);
                setActiveTab('library');
              }}
            />
          )}

          {activeTab === 'queue' && (
            <QueueView
              locale={locale}
              onOpenSource={(id) => {
                setSelectedSourceId(id);
                setActiveTab('library');
              }}
              onRefreshGlobal={refreshWorkspace}
            />
          )}

          {activeTab === 'usage' && <UsageAndAuditView locale={locale} />}
        </main>
      </div>

      {showAddModal && (
        <AddSourceModal
          locale={locale}
          academicNodes={academicNodes}
          seriesList={seriesList}
          collections={collections}
          onClose={() => setShowAddModal(false)}
          onSuccess={() => {
            void refreshWorkspace();
            setActiveTab('queue');
          }}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <MirqahApp />
    </AppErrorBoundary>
  );
}
