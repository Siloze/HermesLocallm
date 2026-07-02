import { Component, OnInit, OnDestroy } from '@angular/core';
import { RouterOutlet, Router, NavigationEnd } from '@angular/router';
import { NgIf } from '@angular/common';
import { FontAwesomeModule, FaIconLibrary } from '@fortawesome/angular-fontawesome';
import {
  faPlus,
  faBars,
  faCog,
  faRobot,
  faBrain,
  faStop,
  faArrowUp,
  faArrowLeft,
  faChevronDown,
  faChevronUp,
  faInfoCircle,
  faMap,
  faFileCode,
  faTerminal,
  faCheckCircle,
  faExclamationTriangle,
  faExclamationCircle,
  faFolderOpen,
  faMagnifyingGlass,
  faArrowsRotate,
  faMessage,
  faComments,
  faTrash,
  faSliders,
  faSpinner,
  faXmark,
  faToolbox,
  faUser,
  faUsers,
  faRightFromBracket,
  faBolt,
  faFolderTree,
  faCloudArrowUp,
  faPaperclip,
  faGlobe,
  faEnvelope,
  faEnvelopeOpen,
  faEnvelopeOpenText,
  faCalendar,
  faDatabase,
  faInbox,
  faFlag,
  faStar,
  faPaperPlane,
  faFile,
  faArchive,
  faSearch,
  faReply,
  faFloppyDisk,
  faChartLine,
  faChartPie,
  faListCheck,
  faTags,
  faTag,
  faNewspaper,
  faServer,
  faWandMagicSparkles,
  faMagic,
  faCheck,
  faCircle,
  faFolder,
  faClock,
  faChevronRight,
  faLock,
  faPen,
  faQuestionCircle,
  faCalendarDay,
  faCalendarDays,
  faCalendarCheck,
  faAnglesLeft,
  faAnglesRight,
  faClockRotateLeft,
  faCirclePause,
  faPlug,
  faLink,
  faArrowUpRightFromSquare,
  faLinkSlash,
  faEye,
  faChartSimple,
  faGaugeHigh,
  faCircleNotch,
  faArrowRight,
  faSyncAlt,
  faCloud,
  faBookOpen,
  faBook,
  faChartBar,
  faPenFancy,
  faPenToSquare,
  faBriefcase,
  faFaceSmile,
  faCode,
  faRocket,
  faLightbulb,
  faBoxOpen,
  faSatelliteDish,
  faComment,
  faLanguage,
  faHashtag,
  faShare,
  faFilePen,
  faFileCirclePlus,
  faFileLines,
  faGripVertical,
  faHourglass,
  faHourglassHalf,
  faEquals,
  faFilter,
  faClipboardList,
  faPalette,
  faHardDrive,
  faCodeBranch,
  faMicrophone,
  faDesktop,
  faCalendarPlus,
  faCalendarXmark,
  faCalendarWeek,
  faLocationDot,
  faRepeat,
  faUserTie,
  faAlignLeft,
  faTriangleExclamation,
  faChevronLeft,
  faList,
  faLayerGroup,
  faHeartPulse,
  faLandmark,
  faShieldHalved,
  faCircleXmark,
  faPlay,
  faPause,
  faRotate,
  faCommentDots,
  faDiagramProject,
  faBuilding,
  faBroom,
  faPowerOff,
  faRss
} from '@fortawesome/free-solid-svg-icons';
import { ErrorService } from './components/error-alert/error.service';
import { AppHeaderComponent } from './components/shared/app-header/app-header.component';
import { ThemeService } from './services/theme-service/theme.service';
import { Subscription, filter, skip } from 'rxjs';

type ConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, NgIf, FontAwesomeModule, AppHeaderComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss'
})
export class AppComponent implements OnInit, OnDestroy {
  private static readonly ERROR_BAR_TIMEOUT_MS = 10000;

  title = 'llm_web_server';
  connectionStatus: ConnectionStatus = 'connected';
  connectionMessage: string = '';
  errorMessage: string | null = null;
  isLoginPage = false;
  isExpanded = false;
  sidebarOpen = false;
  private subs: Subscription[] = [];
  private errorDismissTimer: ReturnType<typeof setTimeout> | null = null;

  get shouldShowBar(): boolean {
    if (this.isLoginPage) return false;
    if (this.errorMessage) return true;
    return this.connectionStatus === 'reconnecting' || this.connectionStatus === 'disconnected';
  }

  get barLabel(): string {
    if (this.errorMessage) return 'Erreur';
    if (this.connectionStatus === 'reconnecting') return 'Reconnexion...';
    return 'Déconnecté';
  }

  get barDetail(): string {
    return this.errorMessage || this.connectionMessage;
  }

  toggleExpand(): void {
    this.isExpanded = !this.isExpanded;
  }

  constructor(
    private errorService: ErrorService,
    private router: Router,
    private themeService: ThemeService,
    library: FaIconLibrary
  ) {
    library.addIcons(
      // Navigation & UI
      faPlus,
      faBars,
      faCog,
      faArrowUp,
      faArrowLeft,
      faChevronDown,
      faChevronUp,
      faXmark,
      faCheck,
      faCircle,
      faSearch,
      faMagnifyingGlass,
      faArrowsRotate,
      faSpinner,
      // AI & Agent
      faRobot,
      faBrain,
      faBolt,
      faMagic,
      faWandMagicSparkles,
      // Chat & Messages
      faMessage,
      faComments,
      faStop,
      faReply,
      faPlay,
      faPause,
      faRotate,
      faCommentDots,
      // Files & Folders
      faFolderOpen,
      faFolderTree,
      faFolder,
      faFile,
      faFileCode,
      faArchive,
      faCloudArrowUp,
      faPaperclip,
      faFloppyDisk,
      // Email
      faEnvelope,
      faEnvelopeOpen,
      faEnvelopeOpenText,
      faInbox,
      faFlag,
      faPaperPlane,
      // Users & Auth
      faUser,
      faUsers,
      faRightFromBracket,
      // Tools & Settings
      faToolbox,
      faSliders,
      faTerminal,
      faServer,
      faDatabase,
      faGlobe,
      faRss,
      faCalendar,
      // Status & Info
      faInfoCircle,
      faCheckCircle,
      faExclamationTriangle,
      faExclamationCircle,
      faTrash,
      faStar,
      faMap,
      // Analytics & Organization
      faChartLine,
      faChartPie,
      faListCheck,
      faTags,
      faTag,
      faNewspaper,
      // Dashboard
      faClock,
      faChevronRight,
      faLock,
      // Scheduled Tasks
      faPen,
      faQuestionCircle,
      faCalendarDays,
      faCalendarCheck,
      faAnglesLeft,
      faAnglesRight,
      faClockRotateLeft,
      faCirclePause,
      faPlug,
      faLink,
      faArrowUpRightFromSquare,
      faLinkSlash,
      faEye,
      faChartSimple,
      faGaugeHigh,
      faCircleNotch,
      faArrowRight,
      faSyncAlt,
      faCloud,
      faBookOpen,
      faBook,
      faChartBar,
      faPen,
      faPenFancy,
      faPenToSquare,
      faBriefcase,
      faFaceSmile,
      faCode,
      faRocket,
      faLightbulb,
      faBoxOpen,
      faSatelliteDish,
      faComments,
      faComment,
      faLanguage,
      faHashtag,
      faShare,
      faFilePen,
      faFileCirclePlus,
      faFileLines,
      faGripVertical,
      faHourglassHalf,
      faEquals,
      faFilter,
      faClipboardList,
      faPalette,
      faHardDrive,
      faCodeBranch,
      faMicrophone,
      faDesktop,
      // Calendar
      faCalendarPlus,
      faCalendarXmark,
      faCalendarWeek,
      faCalendarDay,
      faLocationDot,
      faRepeat,
      faUserTie,
      faAlignLeft,
      faTriangleExclamation,
      faChevronLeft,
      faList,
      faCloud,
      faLayerGroup,
      faHeartPulse,
      faLandmark,
      faShieldHalved,
      faCircleXmark,
      faDiagramProject,
      faBuilding,
      faBroom,
      faPowerOff,
    );
  }

  ngOnDestroy(): void {
    this.clearErrorDismissTimer();
    this.subs.forEach(s => s.unsubscribe());
  }

  ngOnInit(): void {
    this.themeService.initialize();
    this.isLoginPage = this.isAuthSurface(this.router.url);

    this.subs.push(
      this.errorService.error$.subscribe((msg: string | null) => {
        this.errorMessage = msg;
        if (msg) {
          this.connectionStatus = 'disconnected';
          this.connectionMessage = msg;
          this.isExpanded = true;
          this.scheduleErrorDismiss();
          return;
        }

        this.connectionStatus = 'connected';
        this.connectionMessage = '';
        this.clearErrorDismissTimer();
      }),
      this.router.events.pipe(filter((e: unknown): e is NavigationEnd => e instanceof NavigationEnd)).subscribe((e: NavigationEnd) => {
        this.isLoginPage = this.isAuthSurface(e.urlAfterRedirects);
        this.dismissErrorBar();
      })
    );
  }

  private isAuthSurface(url: string): boolean {
    return (
      url.startsWith('/login') ||
      url.startsWith('/register') ||
      url.startsWith('/gateway-starting')
    );
  }

  private scheduleErrorDismiss(): void {
    this.clearErrorDismissTimer();
    this.errorDismissTimer = setTimeout(() => {
      this.dismissErrorBar();
    }, AppComponent.ERROR_BAR_TIMEOUT_MS);
  }

  private clearErrorDismissTimer(): void {
    if (this.errorDismissTimer !== null) {
      clearTimeout(this.errorDismissTimer);
      this.errorDismissTimer = null;
    }
  }

  private dismissErrorBar(): void {
    this.clearErrorDismissTimer();
    this.errorMessage = null;
    this.connectionStatus = 'connected';
    this.connectionMessage = '';
    this.isExpanded = false;
    this.errorService.clearError();
  }
}
