import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';

export interface HelpSection {
  title: string;
  items: string[];
}

@Component({
  selector: 'app-page-help',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './page-help.component.html',
  styleUrls: ['./page-help.component.scss']
})
export class PageHelpComponent {
  @Input() pageTitle = 'How to use this page';
  @Input() sections: HelpSection[] = [];

  visible = false;

  toggle(): void {
    this.visible = !this.visible;
  }

  close(): void {
    this.visible = false;
  }
}
