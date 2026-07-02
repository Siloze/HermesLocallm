import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subscription, timer } from 'rxjs';
import { switchMap } from 'rxjs/operators';

import {
  GatewayStatusService,
  GlobalGatewayStatus,
} from '@platform-services/gateway-status.service';

@Component({
  selector: 'app-gateway-startup',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './gateway-startup.component.html',
  styleUrls: ['./gateway-startup.component.scss'],
})
export class GatewayStartupComponent implements OnInit, OnDestroy {
  readonly pollIntervalMs = 10_000;
  readonly lineRotateMs = 15_000;

  status: GlobalGatewayStatus | null = null;
  isStarting = true;
  isPolling = false;
  isRecovering = false;
  startupLine = 'Dégraissage des boulons de précision';
  failureMessage = '';
  canRetry = false;

  private readonly startupLines: string[] = [
    'Dégraissage des boulons de précision',
    'Calibration des pixels rebelles',
    'Réveil en douceur des hamsters du serveur',
    'Alignement des octets dans le bon sens',
    'Test micro des ventilateurs diplomates',
    'Mise en chauffe du moteur quantique (ou presque)',
    'Polissage des engrenages invisibles',
    'Synchronisation des clignotants internes',
  ];
  private lineIndex = 0;

  private pollSub: Subscription | null = null;
  private startSub: Subscription | null = null;
  private lineSub: Subscription | null = null;
  private hasRecoveryAttempted = false;

  constructor(
    private readonly gatewayStatusService: GatewayStatusService,
    private readonly router: Router,
  ) {}

  ngOnInit(): void {
    this.beginLineRotation();
    this.beginStartupFlow();
  }

  ngOnDestroy(): void {
    this.stopPolling();
    this.startSub?.unsubscribe();
    this.startSub = null;
    this.lineSub?.unsubscribe();
    this.lineSub = null;
  }

  private beginLineRotation(): void {
    this.lineSub?.unsubscribe();
    this.lineSub = timer(this.lineRotateMs, this.lineRotateMs).subscribe(() => {
      this.lineIndex = (this.lineIndex + 1) % this.startupLines.length;
      this.startupLine = this.startupLines[this.lineIndex];
    });
  }

  private beginStartupFlow(): void {
    this.stopPolling();
    this.isStarting = true;
    this.isPolling = false;
    this.isRecovering = false;
    this.status = null;
    this.failureMessage = '';
    this.canRetry = false;
    this.hasRecoveryAttempted = false;

    this.runGatewayAction('start');
  }

  retry(): void {
    if (this.isStarting || this.isRecovering) {
      return;
    }
    this.beginStartupFlow();
  }

  private beginPolling(): void {
    this.stopPolling();
    this.isPolling = true;

    this.pollSub = timer(this.pollIntervalMs, this.pollIntervalMs)
      .pipe(switchMap(() => this.gatewayStatusService.getGatewayStatus()))
      .subscribe({
        next: (status) => {
          this.handleStatus(status, true);
        },
        error: () => {},
      });
  }

  private runGatewayAction(action: 'start' | 'restart'): void {
    this.startSub?.unsubscribe();
    this.startSub = (
      action === 'restart'
        ? this.gatewayStatusService.restartGatewayForCurrentUser()
        : this.gatewayStatusService.startGatewayForCurrentUser()
    ).subscribe({
      next: (status) => this.handleStatus(status, false),
    });
  }

  private handleStatus(status: GlobalGatewayStatus, fromPolling: boolean): void {
    this.status = status;
    this.isStarting = false;

    if (status.ready) {
      this.finish();
      return;
    }

    if (this.shouldAttemptRecovery(status)) {
      if (!this.hasRecoveryAttempted) {
        this.hasRecoveryAttempted = true;
        this.isRecovering = true;
        this.failureMessage = '';
        this.runGatewayAction('restart');
        return;
      }
      this.enterFailureState(status);
      return;
    }

    this.isRecovering = false;
    if (this.isTerminalFailure(status)) {
      this.enterFailureState(status);
      return;
    }

    if (!fromPolling) {
      this.beginPolling();
    }
  }

  private shouldAttemptRecovery(status: GlobalGatewayStatus): boolean {
    if (status.ready) {
      return false;
    }
    const detail = String(status.detail || '').toLowerCase();
    return (
      !status.alive &&
      !status.pending &&
      (
        detail.includes('connection refused') ||
        detail.includes('gateway profile exists') ||
        detail.includes('no running process') ||
        detail.includes('manager unreachable') ||
        status.phase === 'degraded' ||
        status.phase === 'crashed' ||
        status.phase === 'stopped' ||
        status.phase === 'running'
      )
    );
  }

  private isTerminalFailure(status: GlobalGatewayStatus): boolean {
    return !status.ready && !status.pending && !status.alive;
  }

  private enterFailureState(status: GlobalGatewayStatus): void {
    this.stopPolling();
    this.isStarting = false;
    this.isRecovering = false;
    this.canRetry = true;
    this.failureMessage = status.detail || 'Le démarrage de votre runtime a échoué.';
  }

  private finish(): void {
    this.stopPolling();
    this.gatewayStatusService.clearStatus();
    this.router.navigate(['/dashboard'], { replaceUrl: true });
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = null;
    this.isPolling = false;
  }

}
